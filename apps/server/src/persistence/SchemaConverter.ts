/**
 * Offline upgrade of a disposable database copy from a recorded older history to the pinned
 * candidate schema. It builds a new database with the candidate's migrations and copies the data
 * into it, so no old migration runs over a populated table. Nothing at startup calls this.
 */
// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental hashing and no lstat.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";
import { runMigrations } from "./Migrations.ts";
import {
  CONVERTIBLE_TABLES,
  type ConvertibleVariant,
  REBUILT_TABLES,
} from "./SchemaConverterTables.ts";
import manifestJson from "./SchemaManifest.json" with { type: "json" };
import { inspectSchema, SchemaManifest, verifyAgainstManifest } from "./SchemaManifest.ts";
import {
  classifySchema,
  isEmptyDatabaseFile,
  refuseCopy,
  type SchemaPreflight,
} from "./SchemaManifestPreflight.ts";

const candidate = Schema.decodeSync(SchemaManifest)(manifestJson);

export class SchemaConversionRefusedError extends Schema.TaggedError<SchemaConversionRefusedError>()(
  "SchemaConversionRefusedError",
  { classification: Schema.String, reasons: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Only a known older history can be converted, and this one is ${this.classification}: ${this.reasons.join(" ")}`;
  }
}

export class SchemaConversionError extends Schema.TaggedError<SchemaConversionError>()(
  "SchemaConversionError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `No destination was written: ${this.detail}`;
  }
}

/** Where a test can interrupt a conversion. */
export type ConversionStep =
  | "schema-built"
  | `copied ${string}`
  | "sequences-copied"
  | "search-rebuilt"
  | "transferred"
  | "verified";

export interface ConvertedTable {
  readonly table: string;
  readonly rows: number;
  /** Over every copied value and, where the table has one, its rowid; equal in both databases. */
  readonly sha256: string;
}

export interface SchemaConversion {
  readonly variant: ConvertibleVariant;
  /** The preflight's reasons for the variant, including anything unverified about it. */
  readonly history: ReadonlyArray<string>;
  readonly schemaDigest: string;
  readonly tables: ReadonlyArray<ConvertedTable>;
}

const PAGE_ROWS = 1000;

// Anything at one of these beside the destination is somebody else's: SQLite would read a sidecar
// as part of the new database, and earlier builds of this converter wrote the .partial names.
const DESTINATION_SUFFIXES = ["", "-wal", "-shm", "-journal"].flatMap((sidecar) => [
  sidecar,
  `.partial${sidecar}`,
]);

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

// Values stay inside SQLite: reading text into JavaScript cuts it at the first NUL byte. Each is
// rendered losslessly with its storage class.
const canonicalValue = (column: string) => {
  const value = quoted(column);
  return `typeof(${value}) || ':' || CASE typeof(${value})
    WHEN 'text' THEN hex(${value}) WHEN 'blob' THEN hex(${value})
    WHEN 'integer' THEN CAST(${value} AS TEXT) WHEN 'real' THEN format('%!.20e', ${value})
    ELSE '' END`;
};

const digestTable = Effect.fn("SchemaConverter.digestTable")(function* (
  schema: "main" | "source",
  table: string,
  columns: ReadonlyArray<string>,
  hasRowid: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  const hash = NodeCrypto.createHash("sha256");
  const row = columns.map(canonicalValue).join(" || '|' || ");
  const from = `FROM ${schema}.${quoted(table)}`;
  let rows = 0;
  const add = (page: ReadonlyArray<{ readonly data: string }>) => {
    for (const { data } of page) hash.update(`${data}\n`);
    rows += page.length;
  };
  if (!hasRowid) {
    add(yield* sql.unsafe<{ data: string }>(`SELECT ${row} AS data ${from} ORDER BY data`));
  } else {
    let after: string | undefined;
    while (true) {
      const page: ReadonlyArray<{ readonly data: string; readonly position: string }> =
        yield* sql.unsafe<{ data: string; position: string }>(
          `SELECT CAST(rowid AS TEXT) AS position, ${row} AS data ${from}
           ${after === undefined ? "" : "WHERE rowid > CAST(? AS INTEGER)"}
           ORDER BY rowid LIMIT ${PAGE_ROWS}`,
          after === undefined ? [] : [after],
        );
      add(page);
      if (page.length < PAGE_ROWS) break;
      after = page.at(-1)!.position;
    }
  }
  return { table, rows, sha256: hash.digest("hex") } satisfies ConvertedTable;
});

/** The columns copied for each table, led by the rowid where there is one, so it is preserved. */
const transferPlan = Effect.fn("SchemaConverter.transferPlan")(function* (
  variant: ConvertibleVariant,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* Effect.forEach(Object.entries(CONVERTIBLE_TABLES[variant]), ([table, names]) =>
    Effect.gen(function* () {
      const [info] = yield* sql<{ withoutRowid: number }>`
        SELECT wr AS "withoutRowid" FROM pragma_table_list(${table}) WHERE schema = 'main'
      `;
      const hasRowid = info?.withoutRowid === 0;
      const columns = names.split(" ");
      return { table, hasRowid, columns: hasRowid ? ["rowid", ...columns] : columns };
    }),
  );
});

type TransferPlan = Effect.Success<ReturnType<typeof transferPlan>>;

const transfer = Effect.fn("SchemaConverter.transfer")(function* <E, R>(
  plan: TransferPlan,
  afterStep: (step: ConversionStep) => Effect.Effect<void, E, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  // Triggers maintain counts and the search index; the copied rows already carry their results.
  const triggers = yield* sql<{ name: string; sql: string }>`
    SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' ORDER BY name
  `;
  for (const trigger of triggers) yield* sql.unsafe(`DROP TRIGGER main.${quoted(trigger.name)}`);

  for (const { table, columns } of plan) {
    const list = columns.map(quoted).join(", ");
    // Migrations seed a few rows into an empty database; the source's replace them.
    yield* sql.unsafe(`DELETE FROM main.${quoted(table)}`);
    yield* sql.unsafe(
      `INSERT INTO main.${quoted(table)} (${list}) SELECT ${list} FROM source.${quoted(table)}`,
    );
    yield* afterStep(`copied ${table}`);
  }

  // The source's counters can be past its highest id, where later rows were deleted.
  yield* sql`DELETE FROM main.sqlite_sequence`;
  yield* sql`INSERT INTO main.sqlite_sequence SELECT * FROM source.sqlite_sequence`;
  yield* afterStep("sequences-copied");

  yield* rebuildMessageSearch(sql);
  yield* afterStep("search-rebuilt");

  for (const trigger of triggers) yield* sql.unsafe(trigger.sql);
});

/** Everything that differs from what the conversion promises, and the per-table digests. */
const verify = Effect.fn("SchemaConverter.verify")(function* (plan: TransferPlan) {
  const sql = yield* SqlClient.SqlClient;
  const problems: string[] = [];

  const observed = yield* inspectSchema();
  if (!verifyAgainstManifest(observed, candidate).matches) {
    problems.push("the schema does not match the pinned candidate");
  }
  const integrity = yield* sql<{ integrity_check: string }>`PRAGMA main.integrity_check`;
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
    problems.push("integrity_check failed");
  }
  if ((yield* sql`PRAGMA main.foreign_key_check`).length > 0) {
    problems.push("foreign_key_check failed");
  }

  const tables: ConvertedTable[] = [];
  const sequences = { table: "sqlite_sequence", columns: ["name", "seq"], hasRowid: false };
  for (const { table, columns, hasRowid } of [...plan, sequences]) {
    const before = yield* digestTable("source", table, columns, hasRowid);
    const after = yield* digestTable("main", table, columns, hasRowid);
    if (before.rows !== after.rows || before.sha256 !== after.sha256) {
      problems.push(`${table} differs: ${before.rows} source rows, ${after.rows} converted`);
    }
    tables.push(after);
  }

  // What the source has no data for must be empty, not invented by a migration or the transfer.
  const copied = new Map(plan.map(({ table, columns }) => [table, new Set(columns)]));
  const skipped = new Set<string>(["effect_sql_migrations", "sqlite_sequence", ...REBUILT_TABLES]);
  for (const object of observed.objects) {
    if (object.type !== "table" || skipped.has(object.name)) continue;
    const columns = copied.get(object.name);
    const filled =
      columns === undefined
        ? ["1"]
        : (object.columns ?? [])
            .filter((column) => column.hidden === 0 && !columns.has(column.name))
            .map((column) => `${quoted(column.name)} IS NOT NULL`);
    if (filled.length === 0) continue;
    const rows = yield* sql.unsafe(
      `SELECT 1 FROM main.${quoted(object.name)} WHERE ${filled.join(" OR ")} LIMIT 1`,
    );
    if (rows.length > 0) problems.push(`${object.name} has data the source does not`);
  }

  return { problems, tables, schemaDigest: observed.digest };
});

const hashFile = Effect.fn("SchemaConverter.hashFile")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = NodeCrypto.createHash("sha256");
  // A missing -wal and an empty one hold the same data: opening a WAL database creates the file.
  if (yield* fs.exists(filePath)) {
    yield* Stream.runForEach(fs.stream(filePath), (chunk) => Effect.sync(() => hash.update(chunk)));
  }
  return hash.digest("hex");
});

const hashSource = (source: string) => Effect.all([hashFile(source), hashFile(`${source}-wal`)]);

const readPreflight = Effect.fn("SchemaConverter.readPreflight")(function* (
  source: string,
  copiedWith: string | undefined,
  emptyFile: boolean,
) {
  const observed = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(inspectSchema());
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source, readonly: true })));
  return classifySchema(observed, { copiedWith, emptyFile });
});

const refused = ({ classification, reasons }: SchemaPreflight) =>
  new SchemaConversionRefusedError({ classification, reasons: [...reasons] });

// lstat, so a dangling symlink counts as taken.
const isTaken = (file: string) =>
  Effect.tryPromise({
    try: () =>
      NodeFSP.lstat(file).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      ),
    catch: () => new SchemaConversionError({ detail: `${file} could not be checked.` }),
  });

/** Only looks: nothing found here is opened or removed. */
const refuseTakenNames = Effect.fn("SchemaConverter.refuseTakenNames")(function* (
  destination: string,
) {
  for (const suffix of DESTINATION_SUFFIXES) {
    const file = `${destination}${suffix}`;
    if (yield* isTaken(file)) {
      return yield* new SchemaConversionError({ detail: `${file} already exists.` });
    }
  }
});

export interface ConvertDatabaseInput<E, R> {
  /** A disposable copy, never a live database. */
  readonly source: string;
  /** Neither it nor its sidecars may exist. It appears only once everything has been verified. */
  readonly destination: string;
  readonly copiedWith: string | undefined;
  /** `working` is the unpublished database. */
  readonly afterStep?: (step: ConversionStep, working: string) => Effect.Effect<void, E, R>;
}

export const convertDatabase = Effect.fn("SchemaConverter.convertDatabase")(function* <
  E = never,
  R = never,
>(input: ConvertDatabaseInput<E, R>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = path.resolve(input.source);
  const destination = path.resolve(input.destination);

  // Refused before opening: even a read-only open of a WAL database creates files beside it.
  const emptyFile = input.copiedWith === "empty-file" && (yield* isEmptyDatabaseFile(source));
  const untrusted = refuseCopy(input.copiedWith, { emptyFile });
  if (untrusted !== null) return yield* refused(untrusted);
  yield* refuseTakenNames(destination);
  const sourceHash = yield* hashSource(source);
  const preflight = yield* readPreflight(source, input.copiedWith, emptyFile);
  if (preflight.classification !== "known-upgradable") return yield* refused(preflight);
  const variant = preflight.variant as ConvertibleVariant;
  if (!Object.hasOwn(CONVERTIBLE_TABLES, variant)) return yield* refused(preflight);

  const sourceUrl = `${(yield* path.toFileUrl(source)).href}?mode=ro`;

  // A directory only this run knows, on the destination's filesystem so the result can be linked.
  // It is the only thing removed afterwards. A killed run leaves it, with no destination.
  const workDirectory = yield* fs.makeTempDirectory({
    directory: path.dirname(destination),
    prefix: ".schema-convert-",
  });
  return yield* Effect.gen(function* () {
    const working = path.join(workDirectory, "converted.sqlite");
    yield* fs.writeFile(working, new Uint8Array(0), { flag: "wx" });
    const afterStep = (step: ConversionStep) => input.afterStep?.(step, working) ?? Effect.void;
    const converted = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // As the server sets up a new database; it only takes effect before the first table.
      yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
      yield* runMigrations();
      yield* afterStep("schema-built");

      // Rows arrive table by table; foreign_key_check covers them all afterwards.
      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* sql`ATTACH DATABASE ${sourceUrl} AS source`;
      const plan = yield* transferPlan(variant);
      yield* sql.withTransaction(transfer(plan, afterStep));
      yield* afterStep("transferred");
      return yield* sql.withTransaction(verify(plan));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: working })));

    const sourceAfter = yield* hashSource(source);
    if (sourceAfter.join() !== sourceHash.join()) {
      converted.problems.push("the source changed during the conversion");
    }
    if (converted.problems.length > 0) {
      return yield* new SchemaConversionError({ detail: converted.problems.join("; ") });
    }
    yield* afterStep("verified");
    // Checked again for what arrived during the conversion. Unlike a rename, a link never
    // replaces a destination created after this check.
    yield* refuseTakenNames(destination);
    yield* fs.link(working, destination);
    return {
      variant,
      history: preflight.reasons,
      schemaDigest: converted.schemaDigest,
      tables: converted.tables,
    } satisfies SchemaConversion;
  }).pipe(
    Effect.ensuring(
      fs.remove(workDirectory, { recursive: true }).pipe(Effect.ignore({ log: true })),
    ),
  );
});

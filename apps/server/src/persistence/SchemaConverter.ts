/**
 * Offline upgrade of a disposable database copy from a recorded older history to the pinned
 * candidate schema. It builds a new database with the candidate's migrations and copies the data
 * into it, so no old migration runs over a populated table. Nothing at startup calls this.
 */
// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental hashing and no lstat.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as HostProcess from "@t3tools/shared/HostProcess";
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

// A page holds this many rows or this many bytes of values, but always at least one row.
const PAGE_ROWS = 1000;
const PAGE_BYTES = 8 * 1024 * 1024;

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
  // Qualified: the key list being joined has a rowid of its own.
  const value = `t.${quoted(column)}`;
  return `typeof(${value}) || ':' || CASE typeof(${value})
    WHEN 'text' THEN hex(${value}) WHEN 'blob' THEN hex(${value})
    WHEN 'integer' THEN CAST(${value} AS TEXT) WHEN 'real' THEN format('%!.20e', ${value})
    ELSE '' END`;
};

const digestTable = Effect.fn("SchemaConverter.digestTable")(function* (
  schema: "main" | "source",
  table: string,
  columns: ReadonlyArray<string>,
  key: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const hash = NodeCrypto.createHash("sha256");
  const row = columns.map(canonicalValue).join(" || '|' || ");
  const bytes = columns.map((column) => `ifnull(octet_length(${quoted(column)}), 0)`).join(" + ");
  const from = `${schema}.${quoted(table)}`;
  // The keys stay in SQLite, in key order, so a page is a range of positions in this list.
  const keys = key.map((column, index) => `${quoted(column)} AS k${index}`).join(", ");
  yield* sql.unsafe(`CREATE TEMP TABLE digest_keys AS
    SELECT ${keys}, ${bytes} AS bytes FROM ${from} ORDER BY ${key.map(quoted).join(", ")}`);
  const match = key.map((column, index) => `t.${quoted(column)} = keys.k${index}`).join(" AND ");
  let rows = 0;
  while (true) {
    const next = yield* sql.unsafe<{ bytes: number }>(
      "SELECT bytes FROM temp.digest_keys WHERE rowid > ? ORDER BY rowid LIMIT ?",
      [rows, PAGE_ROWS],
    );
    if (next.length === 0) break;
    let size = 0;
    let count = 0;
    while (count < next.length && (count === 0 || size + next[count]!.bytes <= PAGE_BYTES)) {
      size += next[count++]!.bytes;
    }
    const page = yield* sql.unsafe<{ data: string }>(
      `SELECT ${row} AS data FROM temp.digest_keys AS keys
       CROSS JOIN ${from} AS t ON ${match}
       WHERE keys.rowid > ? AND keys.rowid <= ? ORDER BY keys.rowid`,
      [rows, rows + count],
    );
    if (page.length !== count) {
      return yield* new SchemaConversionError({ detail: `${table} could not be read by its key.` });
    }
    for (const { data } of page) hash.update(`${data}\n`);
    rows += count;
  }
  yield* sql`DROP TABLE temp.digest_keys`;
  return { table, rows, sha256: hash.digest("hex") } satisfies ConvertedTable;
});

/**
 * The columns copied for each table, led by the rowid where there is one, so it is preserved. `key`
 * is that rowid, or else the primary key.
 */
const transferPlan = Effect.fn("SchemaConverter.transferPlan")(function* (
  variant: ConvertibleVariant,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* Effect.forEach(Object.entries(CONVERTIBLE_TABLES[variant]), ([table, names]) =>
    Effect.gen(function* () {
      const [info] = yield* sql<{ withoutRowid: number }>`
        SELECT wr AS "withoutRowid" FROM pragma_table_list(${table}) WHERE schema = 'main'
      `;
      const columns = names.split(" ");
      if (info?.withoutRowid === 0) {
        return { table, key: ["rowid"], columns: ["rowid", ...columns] };
      }
      const primaryKey = yield* sql<{ name: string }>`
        SELECT name FROM pragma_table_xinfo(${table}, 'main') WHERE pk > 0 ORDER BY pk
      `;
      return { table, key: primaryKey.map(({ name }) => name), columns };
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

  // 2 is incremental, which the server expects of a database it created.
  const [vacuum] = yield* sql<{ auto_vacuum: number }>`PRAGMA main.auto_vacuum`;
  if (vacuum?.auto_vacuum !== 2) problems.push("auto_vacuum is not incremental");

  const tables: ConvertedTable[] = [];
  const sequences = { table: "sqlite_sequence", columns: ["name", "seq"], key: ["rowid"] };
  for (const { table, columns, key } of [...plan, sequences]) {
    // sqlite_sequence's rowids are its own; only the names and counters carry over.
    const ordered = table === sequences.table ? ["name"] : key;
    const before = yield* digestTable("source", table, columns, ordered);
    const after = yield* digestTable("main", table, columns, ordered);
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

/**
 * Copies the source's main file and write-ahead log, byte for byte, so that SQLite never opens
 * the source: even a read-only open writes to its -shm file.
 */
const stageSource = Effect.fn("SchemaConverter.stageSource")(function* (
  source: string,
  staged: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.copyFile(source, staged);
  if (yield* fs.exists(`${source}-wal`)) yield* fs.copyFile(`${source}-wal`, `${staged}-wal`);
});

/** The path with its directory's symlinks resolved; the file itself need not exist. */
const inRealDirectory = Effect.fn("SchemaConverter.inRealDirectory")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolute = path.resolve(file);
  return path.join(yield* fs.realPath(path.dirname(absolute)), path.basename(absolute));
});

// Composed and decomposed spellings, and either case, are one file on a default macOS filesystem.
const foldName = (file: string) => file.normalize("NFC").toLowerCase();

/** A published database at one of these names would be read as part of the source. */
const refuseSourceSidecar = Effect.fn("SchemaConverter.refuseSourceSidecar")(function* (
  destination: string,
  sources: ReadonlyArray<string>,
) {
  for (const source of sources) {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      if (foldName(`${source}${suffix}`) === foldName(destination)) {
        return yield* new SchemaConversionError({
          detail: `${destination} is one of the source's own file names.`,
        });
      }
    }
  }
});

// A hot rollback journal means the main file alone is half a transaction.
const refuseRollbackJournal = Effect.fn("SchemaConverter.refuseRollbackJournal")(function* (
  source: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const journal = `${source}-journal`;
  if ((yield* fs.exists(journal)) && Number((yield* fs.stat(journal)).size) > 0) {
    return yield* new SchemaConversionError({
      detail: `${journal} is a non-empty journal; take a new copy of the original.`,
    });
  }
});

// Makes the new name durable. Windows cannot open a directory to sync it.
const syncDirectory = Effect.fn("SchemaConverter.syncDirectory")(function* (directory: string) {
  if ((yield* HostProcess.Platform) === "win32") return;
  yield* Effect.tryPromise({
    try: async () => {
      const handle = await NodeFSP.open(directory, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    catch: (cause) => new SchemaConversionError({ detail: String(cause) }),
  }).pipe(
    // The destination is already published and verified, so this cannot undo the conversion.
    Effect.catch((error) => Effect.logWarning("Could not sync the destination's directory", error)),
  );
});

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
  // SQLite keeps a symlinked database's log beside the target, so that is where to look.
  const source = yield* fs.realPath(input.source);

  const emptyFile = input.copiedWith === "empty-file" && (yield* isEmptyDatabaseFile(source));
  const untrusted = refuseCopy(input.copiedWith, { emptyFile });
  if (untrusted !== null) return yield* refused(untrusted);
  const destination = yield* inRealDirectory(input.destination);
  yield* refuseSourceSidecar(destination, [yield* inRealDirectory(input.source), source]);
  yield* refuseTakenNames(destination);
  yield* refuseRollbackJournal(source);
  const sourceHash = yield* hashSource(source);

  // A directory only this run knows, on the destination's filesystem so the result can be linked.
  // It is the only thing removed afterwards. A killed run leaves it, with no destination.
  const makeWorkDirectory = fs.makeTempDirectory({
    directory: path.dirname(destination),
    prefix: ".schema-convert-",
  });
  const convertIn = Effect.fn("SchemaConverter.convertIn")(function* (workDirectory: string) {
    const staged = path.join(workDirectory, "source.sqlite");
    yield* stageSource(source, staged);
    const preflight = yield* readPreflight(staged, input.copiedWith, emptyFile);
    if (preflight.classification !== "known-upgradable") return yield* refused(preflight);
    const variant = preflight.variant as ConvertibleVariant;
    if (!Object.hasOwn(CONVERTIBLE_TABLES, variant)) return yield* refused(preflight);
    const stagedUrl = `${(yield* path.toFileUrl(staged)).href}?mode=ro`;

    const working = path.join(workDirectory, "converted.sqlite");
    // Owner-only, and the published name is a link to this file.
    yield* fs.writeFile(working, new Uint8Array(0), { flag: "wx", mode: 0o600 });
    const afterStep = (step: ConversionStep) => input.afterStep?.(step, working) ?? Effect.void;
    const converted = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // As the server sets up a new database; it only takes effect before the first table.
      yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
      yield* runMigrations();
      yield* afterStep("schema-built");

      // Rows arrive table by table; foreign_key_check covers them all afterwards.
      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* sql`ATTACH DATABASE ${stagedUrl} AS source`;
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
    yield* syncDirectory(path.dirname(destination));
    return {
      variant,
      history: preflight.reasons,
      schemaDigest: converted.schemaDigest,
      tables: converted.tables,
    } satisfies SchemaConversion;
  });

  return yield* Effect.acquireUseRelease(makeWorkDirectory, convertIn, (workDirectory) =>
    fs.remove(workDirectory, { recursive: true }).pipe(Effect.ignore({ log: true })),
  );
});

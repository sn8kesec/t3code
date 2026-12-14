/**
 * Fingerprints a database's schema and migration ledger, so a preflight can tell which migration
 * history it has before anything writes to it. `SchemaManifest.json` records the destination.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Digest is effectful; verify stays a plain function.
import * as NodeCrypto from "node:crypto";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const SchemaColumn = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  notNull: Schema.Number,
  defaultValue: Schema.NullOr(Schema.String),
  primaryKey: Schema.Number,
  // 1 is a hidden virtual table column, 2 a virtual generated one and 3 a stored generated one.
  hidden: Schema.Number,
});

const SchemaObject = Schema.Struct({
  type: Schema.String,
  name: Schema.String,
  table: Schema.String,
  /** Of the exact `sqlite_schema.sql` text; null for the indexes SQLite makes for constraints. */
  sha256: Schema.NullOr(Schema.String),
  columns: Schema.optionalKey(Schema.Array(SchemaColumn)),
});
type SchemaObject = typeof SchemaObject.Type;

const LedgerEntry = Schema.Struct({ id: Schema.Number, name: Schema.String });

export const ObservedSchema = Schema.Struct({
  digest: Schema.String,
  ledger: Schema.Array(LedgerEntry),
  objects: Schema.Array(SchemaObject),
});
export type ObservedSchema = typeof ObservedSchema.Type;

export const SchemaManifest = Schema.Struct({
  sourceCommit: Schema.String,
  ...ObservedSchema.fields,
});
export type SchemaManifest = typeof SchemaManifest.Type;

const columnSignature = (columns: SchemaObject["columns"]) =>
  JSON.stringify(
    columns?.map((column) => [
      column.name,
      column.type,
      column.notNull,
      column.defaultValue,
      column.primaryKey,
      column.hidden,
    ]) ?? null,
  );

const digestInput = (ledger: ObservedSchema["ledger"], objects: ObservedSchema["objects"]) =>
  JSON.stringify([
    ledger.map((entry) => [entry.id, entry.name]),
    objects.map((object) => [
      object.type,
      object.name,
      object.table,
      object.sha256,
      columnSignature(object.columns),
    ]),
  ]);

// Migration 69's FTS5 tables stay in, with the shadow-table DDL SQLite writes. Another SQLite build,
// or one without FTS5 trigram, is refused; refusing is safe, and the preflight classifies it.
/**
 * Reads only. SQL text is hashed as stored: trimming or collapsing it would hide real variants.
 * Against a live database, call inside one deferred read transaction or on a snapshot.
 */
export const inspectSchema = Effect.fn("SchemaManifest.inspectSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const sha256 = (text: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode));

  // ANALYZE statistics tables depend on how a database was used, not on its migrations.
  const rows = yield* sql<{
    readonly type: string;
    readonly name: string;
    readonly tbl_name: string;
    readonly sql: string | null;
  }>`
    SELECT type, name, tbl_name, sql FROM sqlite_schema
    WHERE name NOT GLOB 'sqlite_stat*'
    ORDER BY type, name
  `;
  const objects = yield* Effect.forEach(rows, (row) =>
    Effect.gen(function* () {
      const object: SchemaObject = {
        type: row.type,
        name: row.name,
        table: row.tbl_name,
        sha256: row.sql === null ? null : yield* sha256(row.sql),
      };
      if (row.type !== "table") return object;
      const columns = yield* sql<typeof SchemaColumn.Type>`
        SELECT name, type, "notnull" AS "notNull", dflt_value AS "defaultValue",
          pk AS "primaryKey", hidden
        FROM pragma_table_xinfo(${row.name}, 'main')
        ORDER BY cid
      `;
      return { ...object, columns };
    }),
  );

  const hasLedger = rows.some(
    (row) => row.type === "table" && row.name === "effect_sql_migrations",
  );
  const ledger = hasLedger
    ? yield* sql<typeof LedgerEntry.Type>`
        SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
      `
    : [];

  const overall = yield* sha256(digestInput(ledger, objects));
  return { digest: overall, ledger, objects } satisfies ObservedSchema;
});

const objectKey = (object: SchemaObject) => `${object.type} ${object.name}`;

const repeated = <A>(values: ReadonlyArray<A>) => [
  ...new Set(values.filter((value, index) => values.indexOf(value) !== index)),
];

/** What `observed.digest` should be for its ledger and objects, in the order listed. */
export const digestObservedSchema = ({ ledger, objects }: Omit<ObservedSchema, "digest">) =>
  NodeCrypto.createHash("sha256").update(digestInput(ledger, objects)).digest("hex");

export function verifyAgainstManifest(observed: ObservedSchema, manifest: SchemaManifest) {
  const observedObjects = new Map(observed.objects.map((object) => [objectKey(object), object]));
  const expectedKeys = new Set(manifest.objects.map(objectKey));

  const missing: string[] = [];
  const differing: Array<{ object: string; parts: Array<"table" | "sql" | "columns"> }> = [];
  for (const expected of manifest.objects) {
    const key = objectKey(expected);
    const actual = observedObjects.get(key);
    if (actual === undefined) {
      missing.push(key);
      continue;
    }
    const parts: Array<"table" | "sql" | "columns"> = [];
    if (actual.table !== expected.table) parts.push("table");
    if (actual.sha256 !== expected.sha256) parts.push("sql");
    if (columnSignature(actual.columns) !== columnSignature(expected.columns))
      parts.push("columns");
    if (parts.length > 0) differing.push({ object: key, parts });
  }
  const extra = observed.objects.map(objectKey).filter((key) => !expectedKeys.has(key));

  const observedNames = new Map(observed.ledger.map((entry) => [entry.id, entry.name]));
  const expectedIds = new Set(manifest.ledger.map((entry) => entry.id));
  const ledger = {
    missing: manifest.ledger.filter((entry) => !observedNames.has(entry.id)),
    extra: observed.ledger.filter((entry) => !expectedIds.has(entry.id)),
    renamed: manifest.ledger.flatMap(({ id, name }) => {
      const actual = observedNames.get(id);
      return actual === undefined || actual === name ? [] : [{ id, expected: name, actual }];
    }),
  };

  // The maps above keep one entry per key, so repeats have to be reported on their own.
  const duplicates = {
    objects: repeated(observed.objects.map(objectKey)),
    ledgerIds: repeated(observed.ledger.map((entry) => entry.id)),
  };
  // The observed digest is only a claim: it and the manifest's must both be what the content hashes to.
  const contentDigest = digestObservedSchema(observed);
  const digestMismatch = contentDigest !== manifest.digest || contentDigest !== observed.digest;

  const matches =
    !digestMismatch &&
    [
      missing,
      extra,
      differing,
      ledger.missing,
      ledger.extra,
      ledger.renamed,
      duplicates.objects,
      duplicates.ledgerIds,
    ].every((differences) => differences.length === 0);
  return { matches, digestMismatch, missing, extra, differing, duplicates, ledger };
}

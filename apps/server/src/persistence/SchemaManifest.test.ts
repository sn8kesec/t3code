import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "./Migrations.ts";
import { inspectSchema, SchemaManifest, verifyAgainstManifest } from "./SchemaManifest.ts";
import manifestJson from "./SchemaManifest.json" with { type: "json" };

const manifest = Schema.decodeSync(SchemaManifest)(manifestJson);

const testLayer = () =>
  Layer.merge(NodeSqliteClient.layer({ filename: ":memory:" }), NodeCrypto.layerDigest);

const migratedThrough = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive });
    return yield* inspectSchema();
  });

const migratedThenChanged = (...statements: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* Effect.forEach(statements, (statement) => sql.unsafe(statement));
    return verifyAgainstManifest(yield* inspectSchema(), manifest);
  });

const chiefTables = [
  "table chief_coordination_enrollments",
  "table chief_coordination_interventions",
  "table chief_coordination_outbox",
  "table chief_coordination_questions",
  "table chief_coordination_unrouted_requests",
];
const chiefIndexes = [
  "index chief_coordination_outbox_pending",
  "index chief_coordination_questions_by_chief",
];

describe("schema manifest", () => {
  it.effect("matches a freshly migrated database exactly", () =>
    Effect.gen(function* () {
      const observed = yield* migratedThrough();

      // A failure here means the candidate schema changed, so qualification starts again.
      assert.deepStrictEqual({ sourceCommit: manifest.sourceCommit, ...observed }, manifest);
      assert.isTrue(verifyAgainstManifest(observed, manifest).matches);
      assert.strictEqual(manifest.sourceCommit, "76377abaca8157fe2cf79d7dccdd0c6f0664b8fe");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("adds five Chief tables and two indexes in migrations 124 to 127", () =>
    Effect.gen(function* () {
      const names = (observed: { objects: ReadonlyArray<{ type: string; name: string }> }) =>
        observed.objects
          .filter((object) => !object.name.startsWith("sqlite_"))
          .map((object) => `${object.type} ${object.name}`);
      const before = new Set(names(yield* migratedThrough(123)));

      const added = names(yield* migratedThrough(127)).filter((name) => !before.has(name));

      assert.deepStrictEqual(added, [...chiefIndexes, ...chiefTables]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("rejects a database that stops at 123, without the Chief and Supervisor schema", () =>
    Effect.gen(function* () {
      const result = verifyAgainstManifest(yield* migratedThrough(123), manifest);

      assert.isFalse(result.matches);
      assert.deepStrictEqual(
        result.missing.filter((name) => !name.includes(" sqlite_autoindex_")),
        [
          "index chief_coordination_outbox_pending",
          "index chief_coordination_questions_by_chief",
          "index chief_inbox_entries_by_report",
          "table chief_coordination_enrollments",
          "table chief_coordination_interventions",
          "table chief_coordination_outbox",
          "table chief_coordination_questions",
          "table chief_coordination_supervisors",
          "table chief_coordination_unrouted_requests",
        ],
      );
      // 129 also adds report columns to the inbox table that 122 created.
      assert.deepStrictEqual(result.differing, [
        { object: "table chief_inbox_entries", parts: ["sql", "columns"] },
      ]);
      assert.deepStrictEqual(result.extra, []);
      assert.deepStrictEqual(
        result.ledger.missing.map((entry) => entry.id),
        [124, 125, 126, 127, 128, 129],
      );
      assert.deepStrictEqual(result.ledger.extra, []);
      assert.deepStrictEqual(result.ledger.renamed, []);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("detects a changed trigger", () =>
    Effect.gen(function* () {
      const result = yield* migratedThenChanged(
        "DROP TRIGGER project_association_member_lead_insert",
        `CREATE TRIGGER project_association_member_lead_insert
         BEFORE INSERT ON project_leads BEGIN SELECT 1; END`,
      );

      assert.isFalse(result.matches);
      assert.deepStrictEqual(result.differing, [
        { object: "trigger project_association_member_lead_insert", parts: ["sql"] },
      ]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("detects a changed table definition", () =>
    Effect.gen(function* () {
      const result = yield* migratedThenChanged(
        "ALTER TABLE chief_coordination_enrollments ADD COLUMN tampered TEXT",
      );

      assert.isFalse(result.matches);
      assert.deepStrictEqual(result.differing, [
        { object: "table chief_coordination_enrollments", parts: ["sql", "columns"] },
      ]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("treats a whitespace-only change to stored SQL as a difference", () =>
    Effect.gen(function* () {
      const result = yield* migratedThenChanged(
        "DROP INDEX chief_coordination_outbox_pending",
        `CREATE INDEX chief_coordination_outbox_pending
         ON chief_coordination_outbox (kind, available_at_ms)
         WHERE delivered_at_ms IS NULL AND cancelled_at_ms IS NULL`,
      );

      assert.isFalse(result.matches);
      assert.deepStrictEqual(result.differing, [
        { object: "index chief_coordination_outbox_pending", parts: ["sql"] },
      ]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("detects a different local_project_id column behind the same CREATE text", () =>
    Effect.gen(function* () {
      const observed = yield* migratedThrough();
      const objects = observed.objects.map((object) =>
        object.name === "project_association_requests" && object.columns
          ? {
              ...object,
              columns: object.columns.map((column) =>
                // A plain column where the candidate has a stored generated one.
                column.name === "local_project_id" ? { ...column, hidden: 0 } : column,
              ),
            }
          : object,
      );

      const result = verifyAgainstManifest({ ...observed, objects }, manifest);

      assert.isFalse(result.matches);
      assert.deepStrictEqual(result.differing, [
        { object: "table project_association_requests", parts: ["columns"] },
      ]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("refuses a database without the message search index", () =>
    Effect.gen(function* () {
      // What migration 69 leaves behind on a SQLite without FTS5 trigram.
      const result = yield* migratedThenChanged(
        "DROP TRIGGER orchestration_v2_message_search_insert",
        "DROP TRIGGER orchestration_v2_message_search_update",
        "DROP TRIGGER orchestration_v2_message_search_delete",
        "DROP TABLE orchestration_v2_message_search",
      );

      assert.isFalse(result.matches);
      assert.deepStrictEqual(result.missing, [
        "table orchestration_v2_message_search",
        "table orchestration_v2_message_search_config",
        "table orchestration_v2_message_search_data",
        "table orchestration_v2_message_search_docsize",
        "table orchestration_v2_message_search_idx",
        "trigger orchestration_v2_message_search_delete",
        "trigger orchestration_v2_message_search_insert",
        "trigger orchestration_v2_message_search_update",
      ]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("ignores the statistics tables ANALYZE adds", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`ANALYZE`;
      assert.isNotEmpty(yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'`);

      const observed = yield* inspectSchema();

      assert.strictEqual(observed.digest, manifest.digest);
      assert.isTrue(verifyAgainstManifest(observed, manifest).matches);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("does not take the observed digest's word for the content", () =>
    Effect.gen(function* () {
      const observed = yield* migratedThrough();

      const claimed = verifyAgainstManifest({ ...observed, digest: "0".repeat(64) }, manifest);
      assert.isFalse(claimed.matches);
      assert.isTrue(claimed.digestMismatch);

      // Same objects under the manifest's digest, in an order that does not hash to it.
      const reordered = verifyAgainstManifest(
        { ...observed, objects: observed.objects.toReversed() },
        manifest,
      );
      assert.isFalse(reordered.matches);
      assert.isTrue(reordered.digestMismatch);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("reports a repeated object instead of keeping one of them", () =>
    Effect.gen(function* () {
      const observed = yield* migratedThrough();
      const repeated = observed.objects.find(
        (object) => object.name === "chief_coordination_outbox",
      )!;

      const result = verifyAgainstManifest(
        // The genuine entry comes last, so it is the one a by-key lookup keeps.
        { ...observed, objects: [{ ...repeated, sha256: null }, ...observed.objects] },
        manifest,
      );

      assert.isFalse(result.matches);
      assert.deepStrictEqual(result.duplicates.objects, ["table chief_coordination_outbox"]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("reports a repeated ledger id instead of keeping one of them", () =>
    Effect.gen(function* () {
      const observed = yield* migratedThrough();

      const result = verifyAgainstManifest(
        { ...observed, ledger: [{ id: 123, name: "ChiefCoordination" }, ...observed.ledger] },
        manifest,
      );

      assert.isFalse(result.matches);
      assert.deepStrictEqual(result.duplicates.ledgerIds, [123]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("reports objects the candidate does not have", () =>
    Effect.gen(function* () {
      const result = yield* migratedThenChanged("CREATE VIEW stray AS SELECT 1 AS one");

      assert.isFalse(result.matches);
      assert.deepStrictEqual(result.extra, ["view stray"]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("reports an unknown future migration id", () =>
    Effect.gen(function* () {
      const result = yield* migratedThenChanged(
        "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (130, 'FutureMigration')",
      );

      assert.isFalse(result.matches);
      assert.deepStrictEqual(result.ledger, {
        missing: [],
        extra: [{ id: 130, name: "FutureMigration" }],
        renamed: [],
      });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("reports a migration id that another build named differently", () =>
    Effect.gen(function* () {
      // The .23 app numbered Chief's first migration 123.
      const result = yield* migratedThenChanged(
        "UPDATE effect_sql_migrations SET name = 'ChiefCoordination' WHERE migration_id = 123",
      );

      assert.isFalse(result.matches);
      assert.deepStrictEqual(result.ledger, {
        missing: [],
        extra: [],
        renamed: [{ id: 123, expected: "ProjectAssociations", actual: "ChiefCoordination" }],
      });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("reports the whole ledger as missing from an empty database", () =>
    Effect.gen(function* () {
      const result = verifyAgainstManifest(yield* inspectSchema(), manifest);

      assert.isFalse(result.matches);
      assert.strictEqual(result.ledger.missing.length, manifest.ledger.length);
      assert.strictEqual(result.missing.length, manifest.objects.length);
    }).pipe(Effect.provide(testLayer())),
  );
});

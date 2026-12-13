import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import Migration0124 from "../src/persistence/Migrations/124_ChiefCoordination.ts";
import Migration0125 from "../src/persistence/Migrations/125_SupervisorInterventions.ts";
import Migration0126 from "../src/persistence/Migrations/126_ChiefQuestionLifecycle.ts";
import Migration0127 from "../src/persistence/Migrations/127_ChiefQuestionEnrollment.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";
import main123Json from "../src/persistence/SchemaManifest.main-123.json" with { type: "json" };
import oldChief126Json from "../src/persistence/SchemaManifest.old-chief-126.json" with { type: "json" };
import prefixesJson from "../src/persistence/SchemaManifest.prefixes.json" with { type: "json" };
import manifestJson from "../src/persistence/SchemaManifest.json" with { type: "json" };
import {
  digestObservedSchema,
  inspectSchema,
  ObservedSchema,
} from "../src/persistence/SchemaManifest.ts";
import { classifySchema } from "../src/persistence/SchemaManifestPreflight.ts";
import { preflightFile, recordHistories } from "./schema-preflight.ts";

const testLayer = Layer.merge(NodeServices.layer, NodeCrypto.layerDigest);

const trusted = { copiedWith: "sqlite-backup" };

/** A synthetic database: migrated through an id (0 for none), then changed. */
const synthetic = (through: number | undefined, ...statements: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (through !== 0) yield* runMigrations({ toMigrationInclusive: through });
    yield* Effect.forEach(statements, (statement) => sql.unsafe(statement));
    return yield* inspectSchema();
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

const tamperedTrigger = [
  "DROP TRIGGER project_association_member_lead_insert",
  `CREATE TRIGGER project_association_member_lead_insert
   BEFORE INSERT ON project_leads BEGIN SELECT 1; END`,
];

const classify = (through: number | undefined, ...statements: ReadonlyArray<string>) =>
  synthetic(through, ...statements).pipe(
    Effect.map((observed) => classifySchema(observed, trusted)),
  );

/** The .22 ledger: main's 122 migrations, then Chief's four as 123 to 126. */
const oldChief = (...statements: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 122 });
    for (const [id, name, migration] of [
      [123, "ChiefCoordination", Migration0124],
      [124, "SupervisorInterventions", Migration0125],
      [125, "ChiefQuestionLifecycle", Migration0126],
      [126, "ChiefQuestionEnrollment", Migration0127],
    ] as const) {
      yield* migration;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
    }
    yield* Effect.forEach(statements, (statement) => sql.unsafe(statement));
    return classifySchema(yield* inspectSchema(), trusted);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

it.layer(testLayer)("schema preflight", (it) => {
  it.effect("classifies a database with no ledger or objects as fresh", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* classify(0)).classification, "fresh");
    }),
  );

  it.effect("does not call a database with objects but no ledger fresh", () =>
    Effect.gen(function* () {
      const result = yield* classify(0, "CREATE TABLE stray (a TEXT)");

      assert.strictEqual(result.classification, "unknown");
      assert.include(result.reasons, "extra table stray");
    }),
  );

  it.effect("classifies the candidate as current", () =>
    Effect.gen(function* () {
      const result = yield* classify(undefined);

      assert.strictEqual(result.classification, "current");
      assert.isTrue(result.differences?.matches);
    }),
  );

  it.effect("classifies main at 123 as known-upgradable", () =>
    Effect.gen(function* () {
      const result = yield* classify(123);

      assert.strictEqual(result.classification, "known-upgradable");
      assert.strictEqual(result.variant, "main-123");
      assert.include(result.reasons, "ledger is missing 124_ChiefCoordination");
      assert.include(result.reasons, "missing table chief_coordination_questions");
    }),
  );

  it.effect("classifies the old Chief ledger as known-upgradable, naming the renumbering", () =>
    Effect.gen(function* () {
      const result = yield* oldChief();

      assert.strictEqual(result.classification, "known-upgradable");
      assert.strictEqual(result.variant, "old-chief-126");
      assert.include(
        result.reasons,
        "123_ChiefCoordination is the candidate's 124_ChiefCoordination",
      );
      assert.include(
        result.reasons,
        "126_ChiefQuestionEnrollment is the candidate's 127_ChiefQuestionEnrollment",
      );
      assert.include(result.reasons, "candidate migration 123_ProjectAssociations has not run");
    }),
  );

  it.effect("classifies a changed old Chief schema as unknown", () =>
    Effect.gen(function* () {
      const result = yield* oldChief("DROP INDEX chief_coordination_outbox_pending");

      assert.strictEqual(result.classification, "unknown");
    }),
  );

  it.effect("classifies an exact earlier or later stop as partial", () =>
    Effect.gen(function* () {
      for (const through of [1, 100, 122, 124, 128]) {
        const result = yield* classify(through);
        assert.strictEqual(result.classification, "partial", `through ${through}`);
      }
    }),
  );

  it.effect("classifies ids past the candidate as future", () =>
    Effect.gen(function* () {
      const result = yield* classify(
        undefined,
        "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (130, 'Later')",
      );

      assert.strictEqual(result.classification, "future");
      assert.include(result.reasons, "ledger has extra 130_Later");
    }),
  );

  it.effect("classifies a tampered trigger as unknown", () =>
    Effect.gen(function* () {
      for (const through of [undefined, 123]) {
        const result = yield* classify(through, ...tamperedTrigger);

        assert.strictEqual(result.classification, "unknown");
        assert.include(
          result.reasons,
          "different sql: trigger project_association_member_lead_insert",
        );
      }
    }),
  );

  it.effect("classifies a renamed ledger entry as unknown", () =>
    Effect.gen(function* () {
      const result = yield* classify(
        123,
        "UPDATE effect_sql_migrations SET name = 'ChiefCoordination' WHERE migration_id = 123",
      );

      assert.strictEqual(result.classification, "unknown");
    }),
  );

  it.effect("classifies an export whose content no longer matches its digest as unknown", () =>
    Effect.gen(function* () {
      const observed = yield* synthetic(123);

      // The digest of a recorded history over other content.
      const result = classifySchema({ ...observed, objects: observed.objects.slice(1) }, trusted);

      assert.strictEqual(result.classification, "unknown");
    }),
  );

  it.effect("gives a reason when only the order differs from the candidate", () =>
    Effect.gen(function* () {
      const observed = yield* synthetic(undefined);
      const objects = observed.objects.toReversed();
      const reordered = { ...observed, objects };

      const result = classifySchema(
        { ...reordered, digest: digestObservedSchema(reordered) },
        trusted,
      );

      assert.strictEqual(result.classification, "unknown");
      assert.deepStrictEqual(result.reasons.slice(1), [
        "digest mismatch between the export and the candidate",
      ]);
    }),
  );

  it.effect("refuses a copy without a consistent copy method", () =>
    Effect.gen(function* () {
      const observed = yield* synthetic(undefined);

      for (const copiedWith of [undefined, "", "cp"]) {
        const result = classifySchema(observed, { copiedWith });
        assert.strictEqual(result.classification, "untrusted-copy");
        assert.isNull(result.differences);
      }
      assert.strictEqual(
        classifySchema(observed, { copiedWith: "vacuum-into" }).classification,
        "current",
      );
    }),
  );

  it.effect("reads a database file and an export without changing either", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const database = path.join(directory, "copy.sqlite");
      const exported = path.join(directory, "export.json");
      const observed = yield* Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 123 });
        return yield* inspectSchema();
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: database })));
      yield* fs.writeFileString(
        exported,
        yield* Schema.encodeEffect(fromJsonStringPretty(ObservedSchema))(observed),
      );

      for (const input of [database, exported]) {
        const before = yield* fs.readFile(input);
        for (const copiedWith of ["sqlite-backup", undefined]) {
          const result = yield* preflightFile(input, copiedWith);
          assert.strictEqual(
            result.classification,
            copiedWith === undefined ? "untrusted-copy" : "known-upgradable",
          );
        }
        assert.deepStrictEqual(yield* fs.readFile(input), before);
      }
    }),
  );

  it.effect("fails on a missing file instead of creating it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const database = path.join(yield* fs.makeTempDirectoryScoped(), "absent.sqlite");

      const exit = yield* Effect.exit(preflightFile(database, "sqlite-backup"));

      assert.strictEqual(exit._tag, "Failure");
      assert.isFalse(yield* fs.exists(database));
    }),
  );

  it.effect("has recorded histories that the real migrations still produce", () =>
    Effect.gen(function* () {
      const sourceCommit = "76377abaca8157fe2cf79d7dccdd0c6f0664b8fe";

      const { main123, prefixes } = yield* recordHistories(sourceCommit);

      assert.deepStrictEqual(main123, main123Json);
      assert.deepStrictEqual(prefixes, prefixesJson);
      const head = Math.max(...manifestJson.ledger.map((entry) => entry.id));
      assert.deepStrictEqual(
        prefixes.digests.map((entry) => entry.id),
        Array.from({ length: head - 1 }, (_, index) => index + 1),
      );
      // Needs that build to recreate: schema-manifest.ts variant old-chief-126 --source-commit <sha>.
      assert.strictEqual(oldChief126Json.sourceCommit, "622c6d48e9e818a7d3d3c84f814010c0c13ff328");
    }),
  );
});

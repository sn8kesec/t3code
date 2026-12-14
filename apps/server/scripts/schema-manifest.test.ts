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
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { runMigrations } from "../src/persistence/Migrations.ts";
import { inspectSchema, ObservedSchema } from "../src/persistence/SchemaManifest.ts";
import { assertSourcesMatchCommit, exportSchema, recordVariant } from "./schema-manifest.ts";

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))("schema export", (it) => {
  it.effect("prints what inspectSchema sees without writing to the file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const database = path.join(directory, "fixture.sqlite");
      const observed = yield* Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 123 });
        return yield* inspectSchema();
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: database })));
      const before = yield* fs.readFile(database);

      const printed = yield* exportSchema(database);

      assert.deepStrictEqual(
        yield* Schema.decodeEffect(fromJsonStringPretty(ObservedSchema))(printed),
        observed,
      );
      assert.deepStrictEqual(yield* fs.readFile(database), before);
    }),
  );

  it.effect("sees a committed change still in the WAL, leaving the main file alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const database = path.join(yield* fs.makeTempDirectoryScoped(), "wal.sqlite");

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`PRAGMA wal_autocheckpoint = 0`;
        yield* sql`CREATE TABLE checkpointed (a TEXT)`;
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
        yield* sql`CREATE VIEW only_in_wal AS SELECT a FROM checkpointed`;
        const before = yield* fs.readFile(database);

        const printed = yield* exportSchema(database);

        const exported = yield* Schema.decodeEffect(fromJsonStringPretty(ObservedSchema))(printed);
        assert.include(
          exported.objects.map((object) => object.name),
          "only_in_wal",
        );
        assert.deepStrictEqual(yield* fs.readFile(database), before);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: database })));
    }),
  );

  it.effect("refuses a commit label that is not the checkout's migration sources", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();
      const git = (...args: ReadonlyArray<string>) =>
        spawner.string(
          ChildProcess.make(
            "git",
            [
              "-c",
              "user.name=t",
              "-c",
              "user.email=t@example.invalid",
              "-c",
              "commit.gpgsign=false",
              "-c",
              "core.hooksPath=/dev/null",
              ...args,
            ],
            { cwd: root },
          ),
        );
      const folder = path.join(root, "apps/server/src/persistence/Migrations");
      const migration = path.join(folder, "001_First.ts");
      const commit = Effect.gen(function* () {
        yield* git("add", "-A");
        yield* git("commit", "-m", "change");
        return (yield* git("rev-parse", "HEAD")).trim();
      });
      const refusal = (sourceCommit: string) =>
        assertSourcesMatchCommit(root, sourceCommit).pipe(
          Effect.flip,
          Effect.map((error) => error._tag),
        );
      yield* git("init");
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* fs.writeFileString(migration, "one");
      const first = yield* commit;

      yield* assertSourcesMatchCommit(root, first);
      const tree = (yield* git("rev-parse", `${first}^{tree}`)).trim();
      assert.strictEqual(yield* refusal(tree), "SchemaManifestSourceError");
      assert.strictEqual(yield* refusal("0".repeat(40)), "SchemaManifestSourceError");

      const untracked = path.join(folder, "002_Second.ts");
      yield* fs.writeFileString(untracked, "two");
      assert.strictEqual(yield* refusal(first), "SchemaManifestSourceError");
      yield* fs.remove(untracked);

      yield* fs.writeFileString(migration, "edited");
      assert.strictEqual(yield* refusal(first), "SchemaManifestSourceError");

      const second = yield* commit;
      assert.strictEqual(yield* refusal(first), "SchemaManifestSourceError");
      yield* assertSourcesMatchCommit(root, second);
    }),
  );

  it.effect("refuses a variant name that could reach another file", () =>
    Effect.gen(function* () {
      const error = yield* recordVariant("x/../Migrations.ts#", "0".repeat(40)).pipe(Effect.flip);

      // Not the commit check's refusal: the name has to be rejected before anything else runs.
      assert.strictEqual(error._tag, "SchemaVariantNameError");
    }),
  );

  it.effect("fails on a missing file instead of creating it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const database = path.join(yield* fs.makeTempDirectoryScoped(), "absent.sqlite");

      const exit = yield* Effect.exit(exportSchema(database));

      assert.strictEqual(exit._tag, "Failure");
      assert.isFalse(yield* fs.exists(database));
    }),
  );
});

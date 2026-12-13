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

import { runMigrations } from "../src/persistence/Migrations.ts";
import { inspectSchema, ObservedSchema } from "../src/persistence/SchemaManifest.ts";
import { exportSchema } from "./schema-manifest.ts";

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

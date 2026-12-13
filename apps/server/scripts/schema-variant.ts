#!/usr/bin/env node

// Records an older build's schema as `SchemaManifest.<name>.json`. To run it in that build's
// checkout, copy this file, schema-manifest.ts and src/persistence/SchemaManifest.ts into it; none
// of them counts as a migration source, so the commit check still holds there.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { runMigrations } from "../src/persistence/Migrations.ts";
import { inspectSchema, SchemaManifest } from "../src/persistence/SchemaManifest.ts";
import { assertSourcesMatchCommit } from "./schema-manifest.ts";

const record = Effect.fn("recordSchemaVariant")(function* (name: string, sourceCommit: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* assertSourcesMatchCommit(
    yield* path.fromFileUrl(new URL("../../../", import.meta.url)),
    sourceCommit,
  );
  const observed = yield* Effect.gen(function* () {
    yield* runMigrations();
    return yield* inspectSchema();
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
  const json = yield* Schema.encodeEffect(fromJsonStringPretty(SchemaManifest))({
    sourceCommit,
    ...observed,
  });
  const file = yield* path.fromFileUrl(
    new URL(`../src/persistence/SchemaManifest.${name}.json`, import.meta.url),
  );
  yield* fs.writeFileString(file, `${json}\n`);
});

const command = Command.make(
  "schema-variant",
  {
    name: Argument.String("name"),
    sourceCommit: Flag.String("source-commit").pipe(
      Flag.withSchema(Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/))),
      Flag.withDescription("Full commit hash whose migrations are being recorded."),
    ),
  },
  ({ name, sourceCommit }) => record(name, sourceCommit),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}

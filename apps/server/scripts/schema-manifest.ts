#!/usr/bin/env node

// Digest recipe: an object's sha256 is SHA-256 hex of its exact sqlite_schema.sql (null if none).
// digest is SHA-256 hex of compact JSON [ledger as [id,name], objects as [type,name,table,sha256,c]]
// in listed order. c is itself a compact JSON string: "null", or a table's columns, each as
// [name,type,notNull,defaultValue,primaryKey,hidden].
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Argument, Command, Flag } from "effect/cli";

import { runMigrations } from "../src/persistence/Migrations.ts";
import {
  inspectSchema,
  ObservedSchema,
  SchemaManifest,
} from "../src/persistence/SchemaManifest.ts";

/** The JSON `export` prints. The connection is read-only, so a missing file fails. */
export const exportSchema = Effect.fn("exportSchema")(function* (databasePath: string) {
  const observed = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // One snapshot, so a concurrent writer cannot split the objects from the ledger.
    return yield* sql.withTransaction(inspectSchema());
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath, readonly: true })));
  return yield* Schema.encodeEffect(fromJsonStringPretty(ObservedSchema))(observed);
});

// Rewrites src/persistence/SchemaManifest.json from a fresh in-memory database.
const generate = Effect.fn("generateSchemaManifest")(function* (sourceCommit: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const observed = yield* Effect.gen(function* () {
    yield* runMigrations();
    return yield* inspectSchema();
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
  const json = yield* Schema.encodeEffect(fromJsonStringPretty(SchemaManifest))({
    sourceCommit,
    ...observed,
  });
  const file = yield* path.fromFileUrl(
    new URL("../src/persistence/SchemaManifest.json", import.meta.url),
  );
  yield* fs.writeFileString(file, `${json}\n`);
});

const command = Command.make("schema-manifest").pipe(
  Command.withSubcommands([
    Command.make(
      "generate",
      {
        sourceCommit: Flag.String("source-commit").pipe(
          Flag.withSchema(Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/))),
          Flag.withDescription("Full commit hash whose migrations are being recorded."),
        ),
      },
      ({ sourceCommit }) => generate(sourceCommit),
    ),
    Command.make("export", { database: Argument.String("database") }, ({ database }) =>
      exportSchema(database).pipe(Effect.flatMap(Console.log)),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}

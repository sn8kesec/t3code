#!/usr/bin/env node

// Classifies a database copy's migration history. It never writes to its input.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { runMigrations } from "../src/persistence/Migrations.ts";
import {
  inspectSchema,
  ObservedSchema,
  SchemaManifest,
} from "../src/persistence/SchemaManifest.ts";
import {
  classifySchema,
  isEmptyDatabaseFile,
  prefixIds,
  refuseCopy,
  SchemaPrefixes,
} from "../src/persistence/SchemaManifestPreflight.ts";
import { assertSourcesMatchCommit, exportSchema } from "./schema-manifest.ts";

const SQLITE_HEADER = "SQLite format 3\0";

const isSqliteFile = Effect.fn("isSqliteFile")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.open(filePath, { flag: "r" });
  const header = yield* file.readAlloc(SQLITE_HEADER.length);
  return Option.isSome(header) && new TextDecoder().decode(header.value) === SQLITE_HEADER;
}, Effect.scoped);

/** `input` is an export's JSON or a SQLite copy, which is opened read-only. */
export const preflightFile = Effect.fn("preflightFile")(function* (
  input: string,
  copiedWith: string | undefined,
) {
  // Refused before opening: even a read-only open of a WAL database creates files beside it.
  const emptyFile = copiedWith === "empty-file" && (yield* isEmptyDatabaseFile(input));
  const refusal = refuseCopy(copiedWith, { emptyFile });
  if (refusal !== null) return refusal;
  const fs = yield* FileSystem.FileSystem;
  // A zero-byte database has no SQLite header.
  const json =
    emptyFile || (yield* isSqliteFile(input))
      ? yield* exportSchema(input)
      : yield* fs.readFileString(input);
  const observed = yield* Schema.decodeEffect(fromJsonStringPretty(ObservedSchema))(json);
  return classifySchema(observed, { copiedWith, emptyFile });
});

/** The recorded histories, built by running the real migrations in memory. */
export const recordHistories = Effect.fn("recordHistories")(function* (sourceCommit: string) {
  const through = (id: number) =>
    runMigrations({ toMigrationInclusive: id }).pipe(Effect.andThen(inspectSchema()));
  const digests: Array<{ id: number; digest: string }> = [];
  // main stops at 123, and its migrations are the candidate's first 123.
  const main123 = yield* Effect.gen(function* () {
    let recorded: ObservedSchema | undefined;
    for (const id of prefixIds) {
      const observed = yield* through(id);
      digests.push({ id, digest: observed.digest });
      if (id === 123) recorded = observed;
    }
    return recorded!;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
  return {
    main123: { sourceCommit, ...main123 },
    prefixes: { sourceCommit, digests },
  };
});

// Rewrites SchemaManifest.main-123.json and SchemaManifest.prefixes.json.
const generate = Effect.fn("generateSchemaHistories")(function* (sourceCommit: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* assertSourcesMatchCommit(
    yield* path.fromFileUrl(new URL("../../../", import.meta.url)),
    sourceCommit,
  );
  const histories = yield* recordHistories(sourceCommit);
  const write = Effect.fn("writeSchemaHistory")(function* (name: string, json: string) {
    const file = yield* path.fromFileUrl(
      new URL(`../src/persistence/SchemaManifest.${name}.json`, import.meta.url),
    );
    yield* fs.writeFileString(file, `${json}\n`);
  });
  yield* write(
    "main-123",
    yield* Schema.encodeEffect(fromJsonStringPretty(SchemaManifest))(histories.main123),
  );
  yield* write(
    "prefixes",
    yield* Schema.encodeEffect(fromJsonStringPretty(SchemaPrefixes))(histories.prefixes),
  );
});

const command = Command.make("schema-preflight").pipe(
  Command.withSubcommands([
    Command.make(
      "classify",
      {
        input: Argument.String("input"),
        copiedWith: Flag.String("copied-with").pipe(
          Flag.optional,
          Flag.withDescription(
            "How the copy was taken from the original: sqlite-backup or vacuum-into, or empty-file for a zero-byte database.",
          ),
        ),
      },
      ({ input, copiedWith }) =>
        preflightFile(input, Option.getOrUndefined(copiedWith)).pipe(
          Effect.flatMap((result) => Console.log(JSON.stringify(result, null, 2))),
        ),
    ).pipe(
      Command.withDescription(
        "Takes an export's JSON or a disposable SQLite copy. Creates -wal/-shm files beside a WAL database.",
      ),
    ),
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
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}

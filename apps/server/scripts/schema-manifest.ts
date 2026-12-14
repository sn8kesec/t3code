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
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { runMigrations } from "../src/persistence/Migrations.ts";
import {
  inspectSchema,
  ObservedSchema,
  SchemaManifest,
} from "../src/persistence/SchemaManifest.ts";

export class SchemaManifestSourceError extends Schema.TaggedError<SchemaManifestSourceError>()(
  "SchemaManifestSourceError",
  { sourceCommit: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `This checkout's migration sources are not commit ${this.sourceCommit}: ${this.detail}`;
  }
}

// Migrations import from outside their folder, so everything they can reach has to match.
const MIGRATION_SOURCES = [
  "apps/server/src",
  "packages",
  "pnpm-lock.yaml",
  ":(exclude)apps/server/src/persistence/SchemaManifest*",
];

/** Fails unless the checkout's migration sources are exactly those of `sourceCommit`. */
export const assertSourcesMatchCommit = Effect.fn("assertSourcesMatchCommit")(function* (
  repositoryRoot: string,
  sourceCommit: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const git = (...args: ReadonlyArray<string>) =>
    ChildProcess.make("git", args, { cwd: repositoryRoot });
  const fail = (detail: string) => new SchemaManifestSourceError({ sourceCommit, detail });

  // `git diff` also accepts a tree, which the manifest must not record as a commit.
  const type = yield* spawner.string(git("--no-replace-objects", "cat-file", "-t", sourceCommit));
  if (type.trim() !== "commit") return yield* fail("it is not a commit here.");

  // 1 means they differ; anything above means git could not compare, as with an unknown commit.
  const diff = Number(
    yield* spawner.exitCode(git("diff", "--quiet", sourceCommit, "--", ...MIGRATION_SOURCES)),
  );
  if (diff === 1) return yield* fail("they differ from it.");
  if (diff !== 0) return yield* fail("git could not compare with it. Is it a commit here?");
  const uncommitted = yield* spawner.string(
    git("status", "--porcelain", "--untracked-files=all", "--", ...MIGRATION_SOURCES),
  );
  if (uncommitted.trim() !== "") return yield* fail(`uncommitted changes:\n${uncommitted}`);
});

// A WAL database gets -shm and -wal files beside it even read-only, so export disposable copies only.
// Copy with a SQLite backup: the main file alone misses whatever has not been checkpointed.
/** The JSON `export` prints. The connection is read-only, so a missing file fails. */
export const exportSchema = Effect.fn("exportSchema")(function* (databasePath: string) {
  const observed = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000`;
    // One snapshot, so a concurrent writer cannot split the objects from the ledger.
    return yield* sql.withTransaction(inspectSchema());
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath, readonly: true })));
  return yield* Schema.encodeEffect(fromJsonStringPretty(ObservedSchema))(observed);
});

// Records this checkout's migrations, run on a fresh in-memory database.
const writeManifest = Effect.fn("writeSchemaManifest")(function* (
  fileName: string,
  sourceCommit: string,
) {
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
  const file = yield* path.fromFileUrl(new URL(`../src/persistence/${fileName}`, import.meta.url));
  yield* fs.writeFileString(file, `${json}\n`);
});

export class SchemaVariantNameError extends Schema.TaggedError<SchemaVariantNameError>()(
  "SchemaVariantNameError",
  { variantName: Schema.String },
) {
  override get message(): string {
    return `A variant name is lowercase words and numbers joined by hyphens, not ${this.variantName}`;
  }
}

/**
 * Writes `SchemaManifest.<name>.json` for an older build. To run it in that build's checkout, copy
 * this file and src/persistence/SchemaManifest.ts into it; neither counts as a migration source.
 */
export const recordVariant = Effect.fn("recordSchemaVariant")(function* (
  name: string,
  sourceCommit: string,
) {
  // The name goes into a file URL, where "/", ".." or "#" would reach other files.
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
    return yield* new SchemaVariantNameError({ variantName: name });
  yield* writeManifest(`SchemaManifest.${name}.json`, sourceCommit);
});

const sourceCommitFlag = Flag.String("source-commit").pipe(
  Flag.withSchema(Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/))),
  Flag.withDescription("Full commit hash whose migrations are being recorded."),
);

const command = Command.make("schema-manifest").pipe(
  Command.withSubcommands([
    Command.make("generate", { sourceCommit: sourceCommitFlag }, ({ sourceCommit }) =>
      writeManifest("SchemaManifest.json", sourceCommit),
    ),
    Command.make(
      "variant",
      { name: Argument.String("name"), sourceCommit: sourceCommitFlag },
      ({ name, sourceCommit }) => recordVariant(name, sourceCommit),
    ),
    Command.make("export", { database: Argument.String("database") }, ({ database }) =>
      exportSchema(database).pipe(Effect.flatMap(Console.log)),
    ).pipe(
      Command.withDescription(
        "Takes only a disposable copy, made from the original with the SQLite backup API or VACUUM INTO (a copy of the main file alone is unsafe). Creates -wal/-shm files beside a WAL database.",
      ),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}

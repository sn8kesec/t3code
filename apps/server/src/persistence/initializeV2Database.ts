import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import { isPlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "./Migrations.ts";

export class V2DatabaseImportError extends Schema.TaggedError<V2DatabaseImportError>()(
  "V2DatabaseImportError",
  { sourcePath: Schema.String, destinationPath: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not copy the V1 database at ${this.sourcePath} to ${this.destinationPath}. The V1 database has not been changed, and no V2 database was published.`;
  }
}

const isV2DatabaseImportError = Schema.is(V2DatabaseImportError);

// VACUUM compacts the private copy in place and leaves it in incremental mode, so the server can
// return freed pages; the worker keeps it off the event loop. Exclusive locking, an in-memory
// journal and in-memory temp storage keep every other file off the disk: VACUUM INTO journals its
// target, and VACUUM's working copy of V1 would go to the OS temp directory.
const snapshotWorkerSource = `
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const source = new DatabaseSync(workerData.sourcePath);
try {
  source.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = MEMORY; PRAGMA temp_store = MEMORY; PRAGMA auto_vacuum = INCREMENTAL; VACUUM");
} finally {
  source.close();
}
`;

/**
 * Migrates a private copy of V1 in `workDirectory`, has `verify` check it, then links it into place;
 * any failure publishes nothing, and V1 itself is never opened. The caller owns `workDirectory`, so
 * it removes the store's second name if a crash follows the link.
 */
export const importLegacyDatabase = Effect.fn("importLegacyDatabase")(function* <E1, E, R>(
  destinationPath: string,
  source: {
    readonly path: string;
    readonly copyInto: (destination: string) => Effect.Effect<void, E1>;
  },
  verify: (privatePath: string) => Effect.Effect<void, E, R>,
  workDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourcePath = source.path;
  return yield* Effect.gen(function* () {
    const privateSource = path.join(workDirectory, "source.sqlite");
    yield* source.copyInto(privateSource);
    // A copy keeps a read-only V1's mode, and the worker writes the copy's header.
    for (const file of [privateSource, `${privateSource}-wal`]) {
      if (yield* fs.exists(file)) yield* fs.chmod(file, 0o600);
    }
    const snapshotPath = path.join(workDirectory, "snapshot.sqlite");
    yield* Effect.callback<void, V2DatabaseImportError>((resume) => {
      const fail = (cause: unknown) =>
        resume(Effect.fail(new V2DatabaseImportError({ sourcePath, destinationPath, cause })));
      const worker = new NodeWorkerThreads.Worker(snapshotWorkerSource, {
        eval: true,
        workerData: { sourcePath: privateSource },
      });
      worker.once("error", fail);
      worker.once("exit", (code) =>
        code === 0 ? resume(Effect.void) : fail(new Error(`Snapshot worker exited with ${code}`)),
      );
      // Interruption waits for the worker to exit before the caller removes its directory.
      return Effect.promise(() => worker.terminate());
    });
    yield* fs.rename(privateSource, snapshotPath);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A private file until it is published, so its journal and temp files stay in memory.
      yield* sql`PRAGMA locking_mode = EXCLUSIVE;`;
      yield* sql`PRAGMA journal_mode = MEMORY;`;
      yield* sql`PRAGMA temp_store = MEMORY;`;
      yield* sql`PRAGMA foreign_keys = ON;`;
      yield* runMigrations();
      // Only the main file is published, so nothing may stay behind in a log beside it.
      yield* sql`PRAGMA journal_mode = DELETE;`;
    }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: snapshotPath })),
      Effect.mapError((cause) => new V2DatabaseImportError({ sourcePath, destinationPath, cause })),
    );
    yield* verify(snapshotPath);
    const published = yield* fs.stat(snapshotPath);
    // A link never replaces a V2 database that appeared meanwhile; the guard then refuses to open.
    yield* fs.link(snapshotPath, destinationPath);
    // The published store keeps one name; the guard refuses a second one.
    yield* fs.remove(snapshotPath);
    return { dev: published.dev, ino: Option.getOrUndefined(published.ino) };
  }).pipe(
    Effect.mapError((cause) =>
      isV2DatabaseImportError(cause) || !isPlatformError(cause)
        ? cause
        : new V2DatabaseImportError({ sourcePath, destinationPath, cause }),
    ),
  );
});

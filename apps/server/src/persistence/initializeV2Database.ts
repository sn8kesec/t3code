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

// VACUUM INTO compacts the copy and leaves it in incremental mode, so the server can return freed
// pages; the worker keeps it off the event loop. The source is the private copy, so it opens
// writable: setting the mode may write its header.
const snapshotWorkerSource = `
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const source = new DatabaseSync(workerData.sourcePath);
try {
  source.exec("PRAGMA auto_vacuum = INCREMENTAL");
  source.prepare("VACUUM INTO ?").run(workerData.snapshotPath);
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
        workerData: { sourcePath: privateSource, snapshotPath },
      });
      worker.once("error", fail);
      worker.once("exit", (code) =>
        code === 0 ? resume(Effect.void) : fail(new Error(`Snapshot worker exited with ${code}`)),
      );
      // Interruption waits for the worker to exit before the caller removes its directory.
      return Effect.promise(() => worker.terminate());
    });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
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

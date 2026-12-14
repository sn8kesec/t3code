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

const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

// VACUUM INTO compacts the copy and leaves it in incremental mode, so the server can return freed
// pages; the worker keeps it off the event loop. On the read-only source, setting the mode writes
// the header unless it is NONE, where it only applies to VACUUM INTO; the copy switches the rest.
const snapshotWorkerSource = `
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const source = new DatabaseSync(workerData.sourcePath, { readOnly: true });
try {
  if (source.prepare("PRAGMA auto_vacuum").get().auto_vacuum === 0) {
    source.exec("PRAGMA auto_vacuum = INCREMENTAL");
  }
  source.prepare("VACUUM INTO ?").run(workerData.snapshotPath);
} finally {
  source.close();
}
const copy = new DatabaseSync(workerData.snapshotPath);
try {
  copy.exec("PRAGMA auto_vacuum = INCREMENTAL");
} finally {
  copy.close();
}
`;

// Legacy names have no PID; newer copies stay while their process is alive.
const removeAbandonedCopies = Effect.fn("removeAbandonedCopies")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(directory).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
  );
  for (const entry of entries) {
    const copy = /^\.v2-import-(?:(\d+)-)?[A-Za-z0-9]{6}$/.exec(entry);
    if (copy === null || (copy[1] !== undefined && isProcessAlive(Number(copy[1])))) continue;
    yield* fs.remove(path.join(directory, entry), { recursive: true });
  }
});

/**
 * Migrates a private copy of the V1 database, has `verify` check it, then links it into place; any
 * failure publishes nothing. V1 itself is never opened: `source.copyInto` copies its main file and
 * WAL into the private directory first. The caller decides, under ownership, that it is due. The
 * copied legacy tables stay the source for lazy transcript import.
 */
export const importLegacyDatabase = Effect.fn("importLegacyDatabase")(function* <E1, E, R>(
  destinationPath: string,
  source: {
    readonly path: string;
    readonly copyInto: (destination: string) => Effect.Effect<void, E1>;
  },
  verify: (privatePath: string) => Effect.Effect<void, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(destinationPath);
  const sourcePath = source.path;
  yield* removeAbandonedCopies(directory).pipe(Effect.ignore({ log: true }));
  return yield* Effect.gen(function* () {
    const temporaryDirectory = yield* fs.makeTempDirectoryScoped({
      directory,
      prefix: `.v2-import-${process.pid}-`,
    });
    const privateSource = path.join(temporaryDirectory, "source.sqlite");
    yield* source.copyInto(privateSource);
    const snapshotPath = path.join(temporaryDirectory, "snapshot.sqlite");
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
      // Interruption waits for the worker to exit before the scope removes its directory.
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
    return { dev: published.dev, ino: Option.getOrUndefined(published.ino) };
  }).pipe(
    Effect.scoped,
    Effect.mapError((cause) =>
      isV2DatabaseImportError(cause) || !isPlatformError(cause)
        ? cause
        : new V2DatabaseImportError({ sourcePath, destinationPath, cause }),
    ),
  );
});

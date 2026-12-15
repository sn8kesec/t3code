// @effect-diagnostics nodeBuiltinImport:off -- the VACUUM child needs its raw process handle, and the WAL header is patched in place.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import { isPlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "./Migrations.ts";
import { snapshotVacuumSource } from "./snapshotVacuum.ts";

export class V2DatabaseImportError extends Schema.TaggedError<V2DatabaseImportError>()(
  "V2DatabaseImportError",
  { sourcePath: Schema.String, destinationPath: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not copy the V1 database at ${this.sourcePath} to ${this.destinationPath}. The V1 database has not been changed, and no V2 database was published.`;
  }
}

const isV2DatabaseImportError = Schema.is(V2DatabaseImportError);

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");

/**
 * A WAL-mode file with no WAL beside it keeps every commit in its main file. Marking a private copy
 * of one rollback-mode lets SQLite read it without making an empty -wal beside it.
 */
export const leaveWalMode = (file: string): void => {
  if (NodeFS.existsSync(`${file}-wal`)) return;
  const descriptor = NodeFS.openSync(file, "r+");
  try {
    const header = new Uint8Array(20);
    const read = NodeFS.readSync(descriptor, header, 0, 20, 0);
    const isSqlite = Buffer.from(header.subarray(0, 16)).equals(SQLITE_MAGIC);
    if (read === 20 && isSqlite && header[18] === 2 && header[19] === 2) {
      NodeFS.writeSync(descriptor, new Uint8Array([1, 1]), 0, 2, 18);
    }
  } finally {
    NodeFS.closeSync(descriptor);
  }
};

const OVERRIDDEN = /^(SQLITE_TMPDIR|TMPDIR|TMP|TEMP|NODE_OPTIONS|WATCH_REPORT_DEPENDENCIES)$/i;

/**
 * The VACUUM child's environment: SQLite reads its temp directory once per process, so a child can
 * spill VACUUM's working copy into the private work directory. Every case of each name goes,
 * since Windows matches names without case; NODE_OPTIONS could make `-e` an ES module.
 */
export const snapshotProcessEnvironment = (
  environment: NodeJS.ProcessEnv,
  workDirectory: string,
): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(environment).filter(([name]) => !OVERRIDDEN.test(name))),
  ELECTRON_RUN_AS_NODE: "1",
  SQLITE_TMPDIR: workDirectory,
  TMPDIR: workDirectory,
  TMP: workDirectory,
  TEMP: workDirectory,
});

/** Called with the VACUUM child once it is spawned; tests use it to stop one mid-VACUUM. */
export const SnapshotProcessStarted = Context.Reference<
  (child: NodeChildProcess.ChildProcess) => void
>("t3/persistence/initializeV2Database/SnapshotProcessStarted", { defaultValue: () => () => {} });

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
    // A copy keeps a read-only V1's mode, and the snapshot process writes the copy's header.
    for (const file of [privateSource, `${privateSource}-wal`]) {
      if (yield* fs.exists(file)) yield* fs.chmod(file, 0o600);
    }
    yield* Effect.try({
      try: () => leaveWalMode(privateSource),
      catch: (cause) => new V2DatabaseImportError({ sourcePath, destinationPath, cause }),
    });
    const snapshotPath = path.join(workDirectory, "snapshot.sqlite");
    const environment = snapshotProcessEnvironment(yield* HostProcess.Environment, workDirectory);
    const executable = yield* HostProcess.ExecutablePath;
    const args = (yield* HostProcess.IsExecutable)
      ? ["__snapshot-vacuum", privateSource]
      : ["-e", snapshotVacuumSource, privateSource];
    const started = yield* SnapshotProcessStarted;
    yield* Effect.callback<void, V2DatabaseImportError>((resume) => {
      let settled = false;
      const settle = (effect: Effect.Effect<void, V2DatabaseImportError>) => {
        if (!settled) resume(effect);
        settled = true;
      };
      const fail = (cause: unknown) =>
        settle(Effect.fail(new V2DatabaseImportError({ sourcePath, destinationPath, cause })));
      let child: NodeChildProcess.ChildProcess;
      try {
        child = NodeChildProcess.spawn(executable, args, {
          env: environment,
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
        });
      } catch (cause) {
        fail(cause);
        return;
      }
      let stderr = "";
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4096);
      });
      // A child that never started has no "close" to wait for.
      const exited = new Promise<void>((resolve) => {
        child.once("close", () => resolve());
        child.once("error", () => {
          if (child.pid === undefined) resolve();
        });
      });
      child.once("error", fail);
      child.once("close", (code, signal) =>
        code === 0
          ? settle(Effect.void)
          : fail(new Error(`Snapshot process exited with ${code ?? signal}: ${stderr.trim()}`)),
      );
      if (child.pid !== undefined) started(child);
      // Interruption stops only this child, by its PID, and waits for it before the caller removes
      // the work directory.
      return Effect.promise(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        return exited;
      });
    });
    yield* fs.rename(privateSource, snapshotPath);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A private file until it is published, so its journal stays in memory, never beside it.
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

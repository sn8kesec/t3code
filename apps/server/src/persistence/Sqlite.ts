import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { hasPendingMigrations, runMigrations } from "./Migrations.ts";
import * as DatabaseGuard from "./DatabaseGuard.ts";
import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  changeNoCopyOnWrite,
  type NoCopyOnWriteFlag,
  readNoCopyOnWrite,
} from "../noCopyOnWrite.ts";

const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

export class ServerOwnsDatabaseError extends Schema.TaggedError<ServerOwnsDatabaseError>()(
  "ServerOwnsDatabaseError",
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `Another T3 Code process, usually a running server, owns ${this.stateDir}, and this CLI would change its database schema. Use the \`t3\` that matches the running server, or stop that server, then retry. The database was not changed.`;
  }
}

// Keeps the SqlError type so callers' error channels do not change; the original stays as the cause.
const damagedDatabaseError = (dbPath: string, cause: SqlError.SqlError) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation: "open",
      message: `The T3 Code database at ${dbPath} is damaged or is not a SQLite database, so T3 Code cannot start. To recover, quit T3 Code, then move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. T3 Code creates a new database on the next start.`,
    }),
  });

// CLI commands open the server's database from another process; migrating behind its owner changes the schema it runs on.
const runMigrationsAsOwner = Effect.fn("SqlitePersistence.runMigrationsAsOwner")(function* () {
  // With nothing pending, runMigrations only validates the recorded history and writes nothing.
  if (!(yield* hasPendingMigrations())) return yield* runMigrations();
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath).pipe(
    Effect.catchTags({
      ServerAlreadyRunningError: ({ stateDir }) =>
        Effect.fail(new ServerOwnsDatabaseError({ stateDir })),
    }),
  );
  yield* runMigrations();
}, Effect.scoped);

const makeLayerSetup = <E, R>(migrate: Effect.Effect<unknown, E, R>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // CLI and server write from separate processes; wait rather than fail with SQLITE_BUSY.
      yield* sql`PRAGMA busy_timeout = 5000;`;
      yield* sql`PRAGMA foreign_keys = ON;`;
      // Existing databases need doctor's offline VACUUM to add pointer maps for this mode.
      const tables = yield* sql<{
        readonly count: number;
      }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
      if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
      yield* sql`PRAGMA journal_mode = WAL;`;
      // FULL fsyncs every event commit; NORMAL syncs only at WAL checkpoints.
      // App crashes lose nothing; OS crashes or power loss can roll back post-checkpoint commits without corruption.
      yield* sql`PRAGMA synchronous = NORMAL;`;
      // macOS fsync misses drive caches; F_FULLFSYNC flushes them at checkpoints and is ignored elsewhere.
      yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
      // Keep statement journals and sort spills off the disk.
      // Large statements and open savepoints can increase peak memory use.
      yield* sql`PRAGMA temp_store = MEMORY;`;
      // PASSIVE checkpoints retain peak WAL size until the last connection closes.
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
      yield* migrate;
      // Collecting stats scans every page, and stale small-table stats cause scans after growth; use indexes by default.
      // Connections cache stats; reload after deleting them.
      const statTables = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'`;
      if (statTables.length > 0) {
        yield* sql`DELETE FROM sqlite_stat1;`;
        yield* sql`ANALYZE sqlite_schema;`;
      }
    }).pipe(Effect.withSpan("Sqlite.setup")),
  );

const layerSetup = makeLayerSetup(runMigrations());

const layerClient = (dbPath: string, name: string) =>
  NodeSqliteClient.layer({
    filename: dbPath,
    readerWorker: true,
    // A slow disk then delays writes instead of freezing every client.
    writerWorker: true,
    spanAttributes: {
      "db.name": name,
      "service.name": "t3code-server",
    },
  });

const failDamaged =
  (dbPath: string) =>
  <E>(error: E) =>
    Layer.effect(
      SqlClient.SqlClient,
      Effect.fail(
        SqlError.isSqlError(error) && DatabaseGuard.isDamagedDatabase(error)
          ? damagedDatabaseError(dbPath, error)
          : error,
      ),
    );

const makeLayerFromPath = <E, R>(makeSetup: (dbPath: string) => Layer.Layer<never, E, R>) =>
  Effect.fn("makeSqlitePersistenceLive")(function* (dbPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

    return Layer.provideMerge(makeSetup(dbPath), layerClient(dbPath, path.basename(dbPath))).pipe(
      Layer.catchTag("SqlError", failDamaged(dbPath)),
    );
  }, Layer.unwrap);

export const layerFromPath = makeLayerFromPath(() => layerSetup);

export const layerMemory = Layer.provideMerge(
  layerSetup,
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

/** The connection a server start opened right after the guard's last check. */
export class OpenedStore extends Context.Service<
  OpenedStore,
  Context.Context<SqlClient.SqlClient>
>()("t3/persistence/Sqlite/OpenedStore") {}

/** Reads and changes a directory's No_COW flag; a seam, so tests can drive each outcome. */
export const NoCopyOnWriteFlags = Context.Reference<{
  readonly read: (directory: string) => Effect.Effect<NoCopyOnWriteFlag>;
  readonly change: (directory: string, on: boolean) => Effect.Effect<boolean>;
}>("t3/persistence/Sqlite/NoCopyOnWriteFlags", {
  defaultValue: () => ({
    read: (directory) => Effect.promise(() => readNoCopyOnWrite(directory)),
    change: (directory, on) => Effect.promise(() => changeNoCopyOnWrite(directory, on)),
  }),
});

type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/**
 * Marks a fresh store's directory No_COW, so the store inherits it (see ensureServerDirectories),
 * and returns how to take back that mark, or nothing when this start did not provably make it.
 * Runs uninterruptibly from the mark on; `restore` covers the reads before it.
 */
const markStoreDirectory = Effect.fn("SqlitePersistence.markStoreDirectory")(function* (
  directory: string,
  restore: Restore,
) {
  const flags = yield* NoCopyOnWriteFlags;
  const fs = yield* FileSystem.FileSystem;
  // A failed stat or a missing inode leaves the directory unidentified, so it is never marked.
  const identity = fs.stat(directory).pipe(
    Effect.map(({ dev, ino }) =>
      Option.match(ino, { onNone: () => undefined, onSome: (ino) => `${dev}:${ino}` }),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  const seen = yield* restore(identity);
  if (seen === undefined || (yield* restore(flags.read(directory))) !== "unset") return undefined;
  if ((yield* restore(identity)) !== seen) return undefined;
  if (!(yield* flags.change(directory, true))) return undefined;
  if ((yield* flags.read(directory)) !== "set" || (yield* identity) !== seen) return undefined;
  return Effect.gen(function* () {
    const cleared =
      (yield* identity) === seen &&
      (yield* flags.change(directory, false)) &&
      (yield* flags.read(directory)) === "unset";
    if (!cleared) {
      yield* Effect.logWarning(
        `The start did not open its store, and the No_COW flag it set on ${directory} could not be cleared. Run chattr -C on it.`,
      );
    }
  });
});

/**
 * Runs the guard's last check and opens the store in the caller's scope. The check sits before any
 * write; a fresh store's No_COW mark comes after it, and the check runs again right before the open.
 * A mark this start made is taken back on any exit short of an open store, interruption included.
 */
export const openGuardedStore = Effect.fn("SqlitePersistence.openGuardedStore")(function* (
  guarded: typeof DatabaseGuard.GuardedDatabase.Service,
) {
  const path = yield* Path.Path;
  yield* guarded.prepareOpen;
  const open = Layer.build(
    layerClient(guarded.dbPath, path.basename(guarded.dbPath)).pipe(
      Layer.catchTag("SqlError", failDamaged(guarded.dbPath)),
    ),
  );
  if (guarded.kind !== "fresh") return yield* open;
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const undoMark = yield* markStoreDirectory(path.dirname(guarded.dbPath), restore);
      // Nothing comes between the last check and the open.
      return yield* restore(Effect.andThen(guarded.prepareOpen, open)).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) || undoMark === undefined ? Effect.void : undoMark,
        ),
      );
    }),
  );
});

/**
 * For the process that holds ownership and has run the guard: opens only what the guard passed. A
 * server start brings the connection it opened; anything else checks and opens it here.
 */
export const layerConfig = Layer.unwrap(
  Effect.gen(function* () {
    const guarded = yield* DatabaseGuard.GuardedDatabase;
    const opened = yield* Effect.serviceOption(OpenedStore);
    if (Option.isSome(opened)) {
      return Layer.effectDiscard(guarded.recordOpened).pipe(
        Layer.provideMerge(
          Layer.provideMerge(layerSetup, Layer.succeedContext(opened.value)).pipe(
            Layer.catchTag("SqlError", failDamaged(guarded.dbPath)),
          ),
        ),
      );
    }
    yield* guarded.prepareOpen;
    return Layer.effectDiscard(guarded.recordOpened).pipe(
      Layer.provideMerge(layerFromPath(guarded.dbPath)),
    );
  }),
);

export class DatabaseNotValidatedError extends Schema.TaggedError<DatabaseNotValidatedError>()(
  "DatabaseNotValidatedError",
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `Another T3 Code process owns ${this.stateDir} and has not recorded that it checked this database; a server may still be starting, or another command may be running. Retry once it has started or finished. The database was not changed.`;
  }
}

/**
 * For CLI commands. With no server running, the CLI takes ownership, runs the guard and keeps
 * ownership until its connection closes, so a server or a second CLI meanwhile is refused. A
 * running server's database is opened only once that live server has recorded checking this very
 * file against this build's schema, and pending migrations still run only with no server running.
 */
export const layerCliConfig = Layer.effectContext(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const layerScope = yield* Effect.scope;
    // Acquired in the layer's scope before the connection, so it is released after the close.
    const held = yield* ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath).pipe(
      Scope.provide(layerScope),
      Effect.asSome,
      Effect.catchTags({ ServerAlreadyRunningError: () => Effect.succeedNone }),
    );
    if (Option.isSome(held)) {
      const guarded = yield* DatabaseGuard.guardDatabase(config.dbPath, held.value);
      yield* guarded.prepareOpen;
      return yield* Layer.buildWithScope(layerFromPath(guarded.dbPath), layerScope);
    }
    const stateDir = (yield* Path.Path).dirname(config.serverRuntimeStatePath);
    const validated = yield* DatabaseGuard.ownerValidatedDatabase(
      config.dbPath,
      config.serverRuntimeStatePath,
    );
    if (!validated) return yield* new DatabaseNotValidatedError({ stateDir });
    return yield* Layer.buildWithScope(
      makeLayerFromPath(() => makeLayerSetup(runMigrationsAsOwner()))(config.dbPath),
      layerScope,
    );
  }),
);

// @effect-diagnostics nodeBuiltinImport:off - builds and hashes database files byte for byte.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import * as DatabaseGuard from "./DatabaseGuard.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import {
  generateMigrationHistoryFixture,
  type MigrationHistoryFixtureKind,
} from "./migrationHistory/syntheticFixtures.ts";
import * as Sqlite from "./Sqlite.ts";

const STORE = "statev2.sqlite";
const LOCK = "server-owner.sqlite";

const makeCase = Effect.fn("test.makeCase")(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-guard-" }));
});

const storeIn = (directory: string) => NodePath.join(directory, STORE);

/** Every entry in the directory but the lock, with each file's hash; links by their target. */
const fileState = (directory: string) =>
  Object.fromEntries(
    NodeFS.readdirSync(directory)
      .filter((entry) => entry !== LOCK)
      .toSorted()
      .map((entry) => {
        const file = NodePath.join(directory, entry);
        const stats = NodeFS.lstatSync(file);
        if (stats.isSymbolicLink()) return [entry, `link:${NodeFS.readlinkSync(file)}`];
        if (stats.isDirectory()) return [entry, "directory"];
        const bytes = NodeFS.readFileSync(file);
        const header = bytes.length >= 20 ? `${bytes[18]},${bytes[19]}` : "short";
        return [entry, `${header}:${NodeCrypto.createHash("sha256").update(bytes).digest("hex")}`];
      }),
  );

const isRefusal = Schema.is(DatabaseGuard.DatabaseGuardRefusedError);
const refusalOf = (failure: unknown) => (isRefusal(failure) ? failure.classification : failure);

const holdOwnership = (directory: string) =>
  ServerOwnership.holdServerOwnershipLock(NodePath.join(directory, "server-runtime.json"));

/** Runs the guard and the pre-open check under ownership, as a CLI would. */
const guardAndPrepare = (directory: string, options?: DatabaseGuard.GuardOptions) =>
  Effect.gen(function* () {
    const held = yield* holdOwnership(directory);
    const guarded = yield* DatabaseGuard.guardDatabase(storeIn(directory), held, options);
    yield* guarded.prepareOpen;
    return guarded;
  }).pipe(Effect.scoped);

/** Refused with `classification`, and not one byte or file in the directory changed. */
const expectRefused = Effect.fn("test.expectRefused")(function* (
  directory: string,
  classification: DatabaseGuard.GuardRefusal,
  options?: DatabaseGuard.GuardOptions,
) {
  const before = fileState(directory);
  const failure = yield* Effect.flip(guardAndPrepare(directory, options));
  assert.instanceOf(failure, DatabaseGuard.DatabaseGuardRefusedError);
  assert.equal(failure.classification, classification, failure.message);
  assert.include(failure.message, `Refused (${classification})`);
  assert.deepEqual(fileState(directory), before);
  return failure;
});

const ledgerOf = (file: string) => {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT migration_id AS id FROM effect_sql_migrations ORDER BY migration_id")
      .all()
      .map((row) => Number(row.id));
  } finally {
    db.close();
  }
};

/** A store migrated to `through`, in rollback mode with nothing beside it. */
const migratedStore = (file: string, through?: number) =>
  runMigrations({ toMigrationInclusive: through }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: file })),
  );

/**
 * Writes `change` only to the WAL of a current store, then copies the main file and WAL while the
 * writer is still open, so the main file still holds the exact schema: a frozen main and WAL pair.
 */
const frozenPair = Effect.fn("test.frozenPair")(function* (
  directory: string,
  change: string | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const source = NodePath.join(yield* fs.makeTempDirectoryScoped(), "live.sqlite");
  yield* migratedStore(source);
  const db = new NodeSqlite.DatabaseSync(source);
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    if (change !== null) db.exec(change);
    NodeFS.copyFileSync(source, storeIn(directory));
    NodeFS.copyFileSync(`${source}-wal`, `${storeIn(directory)}-wal`);
  } finally {
    db.close();
  }
});

const WAL_ROWS = `INSERT INTO workflow_store (key, value_json, updated_at) VALUES ('wal-only', '"kept"', 1);`;

const WAL_DRIFTS = {
  "migration 130": `INSERT INTO effect_sql_migrations (migration_id, name) VALUES (130, 'FutureSyntheticMigration');
    CREATE TABLE future_synthetic (id INTEGER PRIMARY KEY);`,
  "extra column": "ALTER TABLE chief_coordination_supervisors ADD COLUMN drift_note TEXT;",
  "deleted trigger": "DROP TRIGGER orchestration_v2_message_search_delete;",
} as const;

const generated = (kind: MigrationHistoryFixtureKind) =>
  Effect.fn("test.generated")(function* (directory: string) {
    yield* generateMigrationHistoryFixture(kind, storeIn(directory));
  });

const testLayer = Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer);

it.layer(testLayer)("DatabaseGuard", (it) => {
  it.effect.each([
    ["old-.22", "known-upgradable"],
    ["old-.23", "known-upgradable"],
    ["main-123", "known-upgradable"],
    ["unknown", "unknown"],
    ["future", "future"],
  ] as const)("refuses %s as %s without changing it", ([kind, classification]) =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* generated(kind)(directory);
      const failure = yield* expectRefused(directory, classification);
      if (classification === "known-upgradable") {
        assert.include(failure.message, "schema-convert.ts");
        assert.include(failure.message, "--copied-with sqlite-backup");
      } else {
        assert.include(failure.message, "were not changed");
      }
    }),
  );

  it.effect.each([124, 125, 126, 127, 128])("refuses a store stopped at %i as partial", (id) =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(storeIn(directory), id);
      yield* expectRefused(directory, "partial");
    }),
  );

  it.effect.each([
    [
      "an extra chief_coordination_supervisors column",
      "ALTER TABLE chief_coordination_supervisors ADD COLUMN drift_note TEXT",
    ],
    [
      "no orchestration_v2_message_search_delete",
      "DROP TRIGGER orchestration_v2_message_search_delete",
    ],
  ])("refuses the candidate ledger with %s as drift", ([, change]) =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(storeIn(directory));
      const db = new NodeSqlite.DatabaseSync(storeIn(directory));
      db.exec(change ?? "");
      db.close();
      yield* expectRefused(directory, "drift");
    }),
  );

  it.effect.each(Object.keys(WAL_DRIFTS) as Array<keyof typeof WAL_DRIFTS>)(
    "sees a drift committed only in the WAL: %s",
    (name) =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        yield* frozenPair(directory, WAL_DRIFTS[name]);
        // The main file alone still matches; only the WAL holds the change.
        const mainOnly = yield* makeCase();
        NodeFS.copyFileSync(storeIn(directory), storeIn(mainOnly));
        yield* guardAndPrepare(mainOnly);
        yield* expectRefused(directory, name === "migration 130" ? "future" : "drift");
      }),
  );

  it.effect("starts a healthy store whose WAL holds new rows, and keeps them", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* frozenPair(directory, WAL_ROWS);
      const guarded = yield* guardAndPrepare(directory);
      assert.equal(guarded.kind, "current");
      const rows = yield* SqlClient.SqlClient.pipe(
        Effect.flatMap((sql) => sql`SELECT key FROM workflow_store WHERE key = 'wal-only'`),
        Effect.provide(Sqlite.layerFromPath(guarded.dbPath)),
      );
      assert.deepEqual(rows, [{ key: "wal-only" }]);
    }),
  );

  it.effect("starts a healthy store with no WAL", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(storeIn(directory));
      assert.equal((yield* guardAndPrepare(directory)).kind, "current");
    }),
  );

  it.effect("restarts a WAL-mode store that was closed cleanly", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(storeIn(directory))));
      assert.equal(NodeFS.readFileSync(storeIn(directory))[18], 2);
      assert.isFalse(NodeFS.existsSync(`${storeIn(directory)}-wal`));
      const before = fileState(directory);
      assert.equal((yield* guardAndPrepare(directory)).kind, "current");
      assert.deepEqual(fileState(directory), before);
    }),
  );

  it.effect.each<readonly [string, (directory: string) => void]>([
    ["an absent main file", () => {}],
    ["a zero-byte main file", (directory) => NodeFS.writeFileSync(storeIn(directory), "")],
  ])("starts fresh from %s and migrates it to the candidate", ([, setup]) =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      setup(directory);
      const guarded = yield* guardAndPrepare(directory);
      assert.equal(guarded.kind, "fresh");
      yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(guarded.dbPath)));
      assert.deepEqual(
        ledgerOf(storeIn(directory)),
        migrationManifest.map(([id]) => id),
      );
    }),
  );

  it.effect.each(
    [false, true].flatMap((emptyMain) =>
      (["-wal", "-journal", "-shm"] as const).map((suffix) => [emptyMain, suffix] as const),
    ),
  )(
    "refuses a non-empty companion beside a missing or empty main (empty main %s, %s)",
    ([emptyMain, suffix]) =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        if (emptyMain) NodeFS.writeFileSync(storeIn(directory), "");
        NodeFS.writeFileSync(`${storeIn(directory)}${suffix}`, "companion bytes");
        yield* expectRefused(directory, "orphan-companion");
      }),
  );

  it.effect("refuses a non-empty rollback journal beside a current store", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(storeIn(directory));
      NodeFS.writeFileSync(`${storeIn(directory)}-journal`, "journal bytes");
      yield* expectRefused(directory, "rollback-journal");
    }),
  );

  it.effect("refuses a SQLite file with no schema objects", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const db = new NodeSqlite.DatabaseSync(storeIn(directory));
      db.exec("PRAGMA user_version = 7");
      db.close();
      assert.isAbove(NodeFS.statSync(storeIn(directory)).size, 0);
      yield* expectRefused(directory, "empty-schema");
    }),
  );

  it.effect("refuses a malformed ledger table", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(storeIn(directory));
      const db = new NodeSqlite.DatabaseSync(storeIn(directory));
      db.exec("DROP TABLE effect_sql_migrations; CREATE TABLE effect_sql_migrations (note TEXT);");
      db.close();
      yield* expectRefused(directory, "unknown");
    }),
  );

  it.effect("refuses a damaged database", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      NodeFS.writeFileSync(storeIn(directory), "not a database, but long enough to have a header");
      const failure = yield* expectRefused(directory, "damaged");
      assert.include(failure.message, "move that file and any -wal and -shm files");
    }),
  );

  it.effect("refuses a symlinked main file, even with only WAL drift behind it", () =>
    Effect.gen(function* () {
      const target = yield* makeCase();
      yield* frozenPair(target, WAL_DRIFTS["extra column"]);
      const targetState = fileState(target);
      const directory = yield* makeCase();
      NodeFS.symlinkSync(storeIn(target), storeIn(directory));
      const failure = yield* expectRefused(directory, "aliased");
      assert.include(failure.message, "Aliased databases are not supported");
      assert.deepEqual(fileState(target), targetState);
    }),
  );

  it.effect("refuses a dangling symlink", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      NodeFS.symlinkSync(NodePath.join(directory, "missing.sqlite"), storeIn(directory));
      yield* expectRefused(directory, "aliased");
    }),
  );

  it.effect("refuses an empty V2 file beside a V1 database as ambiguous", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(NodePath.join(directory, "state.sqlite"), 52);
      NodeFS.writeFileSync(storeIn(directory), "");
      yield* expectRefused(directory, "ambiguous-import");
    }),
  );

  it.effect("refuses cleanly when the snapshot does not fit on disk", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(storeIn(directory));
      yield* expectRefused(directory, "insufficient-space", {
        copyFile: () =>
          Promise.reject(Object.assign(new Error("no space left on device"), { code: "ENOSPC" })),
      });
    }),
  );

  // Each runs after the guard copied the originals and before the writable open.
  it.effect.each<readonly [string, (store: string) => void]>([
    ["a WAL is created", (store: string) => NodeFS.writeFileSync(`${store}-wal`, "new wal")],
    ["the WAL is removed", (store: string) => NodeFS.unlinkSync(`${store}-wal`)],
    [
      "the WAL is replaced with the same bytes",
      (store: string) => {
        NodeFS.copyFileSync(`${store}-wal`, `${store}-wal.next`);
        NodeFS.renameSync(`${store}-wal.next`, `${store}-wal`);
      },
    ],
    [
      "a rollback journal appears",
      (store: string) => NodeFS.writeFileSync(`${store}-journal`, "j"),
    ],
    [
      "the main file is replaced at the same size",
      (store: string) => {
        NodeFS.copyFileSync(store, `${store}.next`);
        NodeFS.renameSync(`${store}.next`, store);
      },
    ],
  ])("fails closed when %s between the copy and the open", ([name, change]) =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      if (name === "a WAL is created") yield* migratedStore(storeIn(directory));
      else yield* frozenPair(directory, WAL_ROWS);
      const failure = yield* Effect.gen(function* () {
        const held = yield* holdOwnership(directory);
        const guarded = yield* DatabaseGuard.guardDatabase(storeIn(directory), held);
        change(storeIn(directory));
        return yield* Effect.flip(guarded.prepareOpen);
      }).pipe(Effect.scoped);
      assert.equal(refusalOf(failure), "changed");
    }),
  );

  it.effect("fails closed when an original changes while it is being copied", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(storeIn(directory));
      const failure = yield* Effect.flip(
        guardAndPrepare(directory, {
          afterSnapshot: () =>
            Effect.sync(() => NodeFS.writeFileSync(`${storeIn(directory)}-wal`, "late wal")),
        }),
      );
      assert.equal(refusalOf(failure), "changed");
    }),
  );

  it.effect("removes its private directory after a pass, a refusal and an interruption", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const snapshots = () =>
        NodeFS.readdirSync(directory).filter((entry) =>
          entry.startsWith(DatabaseGuard.SNAPSHOT_PREFIX),
        );
      yield* migratedStore(storeIn(directory));
      // A killed run's leftover goes on the next start.
      NodeFS.mkdirSync(NodePath.join(directory, `${DatabaseGuard.SNAPSHOT_PREFIX}abandoned`));
      let seen: ReadonlyArray<string> = [];
      let modes: ReadonlyArray<number> = [];
      const recordSnapshots = () =>
        Effect.sync(() => {
          seen = snapshots();
          modes = seen.map(
            (entry) => NodeFS.statSync(NodePath.join(directory, entry)).mode & 0o777,
          );
        });

      yield* guardAndPrepare(directory, { afterSnapshot: recordSnapshots });
      assert.lengthOf(seen, 1);
      assert.deepEqual(modes, [0o700]);
      assert.deepEqual(snapshots(), []);

      const db = new NodeSqlite.DatabaseSync(storeIn(directory));
      db.exec("DROP TRIGGER orchestration_v2_message_search_delete");
      db.close();
      yield* Effect.flip(guardAndPrepare(directory, { afterSnapshot: recordSnapshots }));
      assert.lengthOf(seen, 1);
      assert.deepEqual(snapshots(), []);

      const interrupted = yield* Effect.exit(
        guardAndPrepare(directory, {
          afterSnapshot: () => recordSnapshots().pipe(Effect.andThen(Effect.interrupt)),
        }),
      );
      assert.isTrue(Exit.hasInterrupts(interrupted));
      assert.lengthOf(seen, 1);
      assert.deepEqual(snapshots(), []);
    }),
  );

  it.effect("imports V1 only after the guard, and the published store passes it", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const legacy = NodePath.join(directory, "state.sqlite");
      yield* migratedStore(legacy, 52);
      const legacyBytes = NodeFS.readFileSync(legacy);
      yield* Effect.gen(function* () {
        const held = yield* holdOwnership(directory);
        const guarded = yield* DatabaseGuard.guardDatabase(storeIn(directory), held);
        assert.equal(guarded.kind, "import-v1");
        assert.isFalse(NodeFS.existsSync(storeIn(directory)), "the guard itself publishes nothing");
        yield* guarded.prepareOpen;
      }).pipe(Effect.scoped);
      assert.deepEqual(
        ledgerOf(storeIn(directory)),
        migrationManifest.map(([id]) => id),
      );
      assert.equal((yield* guardAndPrepare(directory)).kind, "current");
      assert.deepEqual(NodeFS.readFileSync(legacy), legacyBytes);
    }),
  );

  const layerHome = (directory: string) =>
    ServerConfig.layerTest(directory, directory).pipe(Layer.provide(testLayer));

  const layerCli = (directory: string) =>
    Sqlite.layerCliConfig.pipe(Layer.provide(layerHome(directory)));

  // An empty home and environment, so no boot service installed on this machine is read.
  const asServer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const home = yield* makeCase();
      return yield* effect.pipe(
        Effect.provide(ProcessRunner.layer),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );
    });

  it.effect(
    "runs the server's guard only under its ownership, and keeps others out meanwhile",
    () =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(layerHome(directory)));
        yield* migratedStore(config.dbPath);
        const leftover = NodePath.join(
          NodePath.dirname(config.dbPath),
          `${DatabaseGuard.SNAPSHOT_PREFIX}leftover`,
        );
        NodeFS.mkdirSync(leftover);

        // Another owner first: the guard never runs, so even the leftover stays.
        const other = yield* Effect.flip(
          Effect.scoped(
            ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath).pipe(
              Effect.andThen(asServer(DatabaseGuard.acquireOwnershipAndGuard(config))),
            ),
          ),
        );
        assert.equal(other._tag, "ServerAlreadyRunningError");
        assert.isTrue(NodeFS.existsSync(leftover));

        const services = yield* Effect.context<
          | FileSystem.FileSystem
          | Path.Path
          | Digest.Digest
          | SecureRandom.SecureRandom
          | ChildProcessSpawner.ChildProcessSpawner
        >();
        const during: Array<string> = [];
        const { guarded } = yield* asServer(
          DatabaseGuard.acquireOwnershipAndGuard(config, {
            afterSnapshot: () =>
              Effect.gen(function* () {
                during.push(
                  ServerOwnership.isServerOwnershipHeld(config.serverRuntimeStatePath)
                    ? "owned"
                    : "unowned",
                );
                // A second server and a CLI each try to open the store mid-validation.
                const server = yield* Effect.flip(
                  Effect.scoped(asServer(DatabaseGuard.acquireOwnershipAndGuard(config))),
                );
                during.push(server._tag);
                const cli = yield* Effect.flip(
                  Effect.void.pipe(Effect.provide(layerCli(directory))),
                );
                during.push(cli._tag);
              }).pipe(Effect.orDie, Effect.provide(services)),
          }),
        ).pipe(Effect.scoped);
        assert.deepEqual(during, [
          "owned",
          "ServerAlreadyRunningError",
          "DatabaseNotValidatedError",
        ]);
        assert.equal(guarded.kind, "current");
        assert.isFalse(NodeFS.existsSync(leftover));
      }),
  );

  it.effect("fails a second CLI while the first holds ownership for its open", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(layerHome(directory)));
      yield* migratedStore(config.dbPath);
      const before = fileState(NodePath.dirname(config.dbPath));
      // What the first CLI holds from its guard until its open has finished.
      const second = yield* Effect.flip(
        Effect.scoped(
          ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath).pipe(
            Effect.andThen(Effect.void.pipe(Effect.provide(layerCli(directory)))),
          ),
        ),
      );
      assert.instanceOf(second, Sqlite.DatabaseNotValidatedError);
      assert.deepEqual(fileState(NodePath.dirname(config.dbPath)), before);
      // Once the first has finished, the next CLI opens it.
      yield* Effect.void.pipe(Effect.provide(layerCli(directory)));
    }),
  );
});

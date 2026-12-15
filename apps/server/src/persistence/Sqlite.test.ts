// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import type { NoCopyOnWriteFlag } from "../noCopyOnWrite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { makePersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { isLockHeld } from "../validatedOwner.ts";
import * as DatabaseGuard from "./DatabaseGuard.ts";
import { BUILD_MIGRATION_HEAD } from "./databaseMigrationHead.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import { PINNED_SCHEMA_DIGEST } from "./SchemaManifestPreflight.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const workerData = vi.hoisted((): Array<unknown> => []);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      workerData.push(args[1]?.workerData);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

// Linux names an open, already-deleted file "<path> (deleted)" in /proc/self/fd.
// SQLite names its temp files "etilqs_*" and, without TMPDIR, puts them in
// /var/tmp while os.tmpdir() is /tmp, so match the name, not the directory.
const openDeletedTempFiles = () =>
  NodeFS.readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const target = NodeFS.readlinkSync(`/proc/self/fd/${fd}`);
      return target.includes("/etilqs_") && target.endsWith(" (deleted)") ? [target] : [];
    } catch {
      return [];
    }
  });

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "keeps a write transaction's statement journal off the temp directory",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-temp-"));
    const persistence = SqlitePersistence.layerFromPath(
      NodePath.join(tempDir, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE journal_probe(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)`;
      for (let id = 0; id < 64; id++) {
        yield* sql`INSERT INTO journal_probe VALUES (${id}, ${"x".repeat(4096)})`;
      }
      const before = new Set(openDeletedTempFiles());
      const opened = yield* sql.withTransaction(
        Effect.gen(function* () {
          // A multi-row update can fail halfway, so SQLite journals every page
          // it changes, here well past the 64 KiB it holds in memory by default.
          yield* sql`UPDATE journal_probe SET payload = payload || 'y'`;
          return openDeletedTempFiles().filter((target) => !before.has(target));
        }),
      );
      assert.deepEqual(opened, []);
    }).pipe(
      Effect.provide(persistence),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  },
);

it.effect("drops planner statistics a database already has", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-stats-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  const persistence = () =>
    SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE walk_probe(node_id TEXT PRIMARY KEY, parent_node_id TEXT)`;
      yield* sql`INSERT INTO walk_probe VALUES ('node-1', NULL), ('node-2', 'node-1')`;
      yield* sql`ANALYZE walk_probe`;
    }).pipe(Effect.provide(persistence()));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const stats = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM sqlite_stat1
      `;
      assert.equal(stats[0]?.count, 0);
      // A connection still using the old stats scans the table at each step.
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH RECURSIVE retained(node_id) AS (
          SELECT 'node-2'
          UNION
          SELECT parent.parent_node_id FROM walk_probe AS parent
          INNER JOIN retained ON parent.node_id = retained.node_id
        )
        SELECT node_id FROM retained
      `;
      assert.include(
        plan.map((row) => row.detail),
        "SEARCH parent USING INDEX sqlite_autoindex_walk_probe_1 (node_id=?)",
      );
    }).pipe(Effect.provide(persistence()));
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("upgrades an existing database on a read-write worker connection", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-upgrade-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    const startedBefore = workerData.length;

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    assert.deepInclude(workerData.slice(startedBefore), {
      filename: dbPath,
      readOnly: false,
      requireWal: false,
      allowExtension: false,
      prepareCacheSize: 200,
    });
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("names a database file that is not SQLite", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-notadb-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  NodeFS.writeFileSync(dbPath, "not a db\n");

  return Effect.gen(function* () {
    const opened = yield* Effect.void.pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
      Effect.result,
    );

    assert.equal(opened._tag, "Failure");
    if (opened._tag === "Failure") {
      assert.isTrue(SqlError.isSqlError(opened.failure));
      assert.include(opened.failure.message, dbPath);
    }
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

/** Owns the home as a running server would; `validated` also records that it checked the database. */
const ownT3Home = Effect.fn(function* ({ validated }: { readonly validated: boolean }) {
  const config = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const ownership = yield* ServerOwnership.acquireServerOwnership(
    config.serverRuntimeStatePath,
  ).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
  yield* ownership.publish(yield* makePersistedServerRuntimeState({ config, port: 1 }));
  if (!validated) return;
  const dbPath = NodePath.join(
    NodeFS.realpathSync(NodePath.dirname(config.dbPath)),
    NodePath.basename(config.dbPath),
  );
  const { dev, ino } = NodeFS.statSync(dbPath, { bigint: true });
  yield* ownership.recordValidatedDatabase({
    path: dbPath,
    dev: String(dev),
    ino: String(ino),
    manifestDigest: PINNED_SCHEMA_DIGEST,
    migrationHead: BUILD_MIGRATION_HEAD,
  });
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerT3Home = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-cli-" });

/** This process's descriptors open on `file`, deleted or not; worker threads share them. */
const openDescriptors = (file: string) =>
  HostProcess.Platform.defaultValue() === "linux"
    ? NodeFS.readdirSync("/proc/self/fd").filter((fd) => {
        try {
          const target = NodeFS.readlinkSync(`/proc/self/fd/${fd}`);
          return target === file || target === `${file} (deleted)`;
        } catch {
          return false;
        }
      })
    : NodeChildProcess.execFileSync(
        "/usr/sbin/lsof",
        ["-n", "-P", "-Fn", "-p", String(process.pid)],
        {
          encoding: "utf8",
        },
      )
        .split("\n")
        .filter((line) => line === `n${file}`);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "a server start's early open",
  (it) => {
    const fixture = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-open-" }),
      );
      return {
        directory,
        dbPath: NodePath.join(directory, "statev2.sqlite"),
        serverRuntimeStatePath: NodePath.join(directory, "server-runtime.json"),
        lockPath: NodePath.join(directory, "server-owner.sqlite"),
      };
    });
    const start = (config: Effect.Success<typeof fixture>) =>
      DatabaseGuard.acquireOwnershipGuardAndOpen(
        config,
        {},
        SqlitePersistence.openGuardedStore,
      ).pipe(
        Effect.provide(ProcessRunner.layer),
        Effect.provideService(HostProcess.HomeDirectory, config.directory),
        Effect.provideService(HostProcess.Environment, {}),
      );

    it.effect("initializes persistence once, on the connection the start opened", () =>
      Effect.gen(function* () {
        const config = yield* fixture;
        const startedBefore = workerData.length;
        const { guarded, opened } = yield* start(config);
        const layer = SqlitePersistence.layerConfig.pipe(
          Layer.provide(
            Layer.mergeAll(
              // Checking or opening the store by its path again would run this.
              Layer.succeed(DatabaseGuard.GuardedDatabase, {
                ...guarded,
                prepareOpen: Effect.die(new Error("the store was checked and opened again")),
              }),
              Layer.succeed(SqlitePersistence.OpenedStore, opened),
            ),
          ),
        );
        const migrated = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual(sql, Context.get(opened, SqlClient.SqlClient));
          const rows = yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM effect_sql_migrations
        `;
          return rows[0]?.n;
        }).pipe(Effect.provide(layer));
        assert.equal(migrated, migrationManifest.length);
        // A writer worker is what each persistence initialization starts.
        const writers = workerData
          .slice(startedBefore)
          .filter(
            (data) =>
              typeof data === "object" &&
              data !== null &&
              "filename" in data &&
              data.filename === config.dbPath &&
              "requireWal" in data &&
              data.requireWal === false,
          );
        assert.lengthOf(writers, 1);
      }).pipe(Effect.scoped),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "closes the early connection, then releases ownership, when a later step fails",
      () =>
        Effect.gen(function* () {
          const config = yield* fixture;
          // At each close in this process while the failed start unwinds: is ownership still held,
          // and how many descriptors does the store still have? The store closes on its worker.
          const closes: Array<{ readonly held: boolean; readonly storeOpen: number }> = [];
          let watching = false;
          const close = NodeSqlite.DatabaseSync.prototype.close;
          const spy = vi
            .spyOn(NodeSqlite.DatabaseSync.prototype, "close")
            .mockImplementation(function (this: NodeSqlite.DatabaseSync) {
              close.call(this);
              if (!watching) return;
              watching = false;
              closes.push({
                held: isLockHeld(config.lockPath),
                storeOpen: openDescriptors(config.dbPath).length,
              });
              watching = true;
            });
          yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));

          const failed = yield* Effect.gen(function* () {
            yield* start(config);
            assert.isAbove(openDescriptors(config.dbPath).length, 0);
            assert.isTrue(isLockHeld(config.lockPath));
            watching = true;
            return yield* Effect.fail("a later step failed");
          }).pipe(Effect.scoped, Effect.flip);
          watching = false;

          assert.equal(failed, "a later step failed");
          const released = closes.findIndex(({ held }) => !held);
          assert.isAtLeast(released, 0);
          assert.equal(closes[released]?.storeOpen, 0);
          assert.deepEqual(openDescriptors(config.dbPath), []);
          assert.isTrue(NodeFS.existsSync(config.lockPath));
          assert.isFalse(isLockHeld(config.lockPath));
          const next = yield* ServerOwnership.lockServerOwnership(
            config.serverRuntimeStatePath,
          ).pipe(
            Effect.andThen(Effect.sync(() => isLockHeld(config.lockPath))),
            Effect.scoped,
            Effect.provide(ProcessRunner.layer),
          );
          assert.isTrue(next);
        }).pipe(Effect.scoped),
    );

    /** How the No_COW flag behaves, and whether a store appears once the start reads or marks. */
    interface FlagCase {
      readonly initial: NoCopyOnWriteFlag;
      /** "unseen": chattr succeeds, yet the flag reads back unchanged. */
      readonly marks?: boolean | "unseen";
      readonly unmarks?: boolean;
      readonly storeAppears?: "on first read" | "on mark";
      /** Something else that happens to the start; each leaves the store unopened. */
      readonly afterwards?:
        | "interrupted on mark"
        | "open fails"
        | "directory swapped on first read";
      readonly events: ReadonlyArray<string>;
      readonly flagAfter: NoCopyOnWriteFlag;
      readonly warned?: boolean;
    }
    const FLAG_CASES: ReadonlyArray<readonly [string, FlagCase]> = [
      [
        "marks the directory, checks again, then opens",
        {
          initial: "unset",
          marks: true,
          events: ["check", "read:unset", "mark", "read:set", "check"],
          flagAfter: "set",
        },
      ],
      [
        "neither marks nor undoes when it cannot read the flag",
        {
          initial: "unknown",
          storeAppears: "on first read",
          events: ["check", "read:unknown", "check"],
          flagAfter: "unknown",
        },
      ],
      [
        "neither marks nor undoes a flag already set",
        {
          initial: "set",
          storeAppears: "on first read",
          events: ["check", "read:set", "check"],
          flagAfter: "set",
        },
      ],
      [
        "never undoes a mark that failed",
        {
          initial: "unset",
          marks: false,
          storeAppears: "on mark",
          events: ["check", "read:unset", "mark", "check"],
          flagAfter: "unset",
        },
      ],
      [
        "never undoes a mark it could not read back",
        {
          initial: "unset",
          marks: "unseen",
          storeAppears: "on mark",
          events: ["check", "read:unset", "mark", "read:unset", "check"],
          flagAfter: "unset",
        },
      ],
      [
        "undoes its own mark when the check after it refuses, and sees the flag off",
        {
          initial: "unset",
          marks: true,
          unmarks: true,
          storeAppears: "on mark",
          events: ["check", "read:unset", "mark", "read:set", "check", "unmark", "read:unset"],
          flagAfter: "unset",
        },
      ],
      [
        "undoes its mark when interrupted right after it",
        {
          initial: "unset",
          marks: true,
          unmarks: true,
          afterwards: "interrupted on mark",
          events: ["check", "read:unset", "mark", "read:set", "unmark", "read:unset"],
          flagAfter: "unset",
        },
      ],
      [
        "undoes its mark when the open after it fails",
        {
          initial: "unset",
          marks: true,
          unmarks: true,
          afterwards: "open fails",
          events: ["check", "read:unset", "mark", "read:set", "check", "unmark", "read:unset"],
          flagAfter: "unset",
        },
      ],
      [
        "never marks a directory swapped after its identity was taken",
        {
          initial: "unset",
          marks: true,
          afterwards: "directory swapped on first read",
          events: ["check", "read:unset", "check"],
          flagAfter: "unset",
        },
      ],
      [
        "reports an undo that failed",
        {
          initial: "unset",
          marks: true,
          unmarks: false,
          storeAppears: "on mark",
          events: ["check", "read:unset", "mark", "read:set", "check", "unmark"],
          flagAfter: "set",
          warned: true,
        },
      ],
    ];

    it.effect.each(FLAG_CASES)("on a fresh store's directory, %s", ([, spec]) =>
      Effect.gen(function* () {
        const config = yield* fixture;
        const swappedAway = `${config.directory}-swapped`;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(swappedAway, { recursive: true, force: true })),
        );
        const events: Array<string> = [];
        const warnings: Array<unknown> = [];
        let flag = spec.initial;
        const appear = (when: FlagCase["storeAppears"]) => {
          if (spec.storeAppears === when && !NodeFS.existsSync(config.dbPath)) {
            NodeFS.writeFileSync(config.dbPath, "");
          }
        };
        const flags = {
          read: (directory: string) =>
            Effect.sync(() => {
              assert.equal(directory, config.directory);
              events.push(`read:${flag}`);
              appear("on first read");
              if (spec.afterwards === "directory swapped on first read" && events.length === 2) {
                NodeFS.renameSync(config.directory, swappedAway);
                NodeFS.mkdirSync(config.directory, { mode: 0o700 });
              }
              return flag;
            }),
          change: (directory: string, on: boolean) =>
            Effect.withFiber((fiber) => {
              assert.equal(directory, config.directory);
              events.push(on ? "mark" : "unmark");
              const outcome = (on ? spec.marks : spec.unmarks) ?? false;
              if (outcome === true) flag = on ? "set" : "unset";
              if (on) appear("on mark");
              if (on && spec.afterwards === "interrupted on mark") fiber.interruptUnsafe();
              return Effect.succeed(outcome !== false);
            }),
        };
        // A directory where the store should be: the check passes, and SQLite cannot open it.
        const unopenable = NodePath.join(config.directory, "unopenable");
        if (spec.afterwards === "open fails") NodeFS.mkdirSync(unopenable);
        const started = yield* DatabaseGuard.acquireOwnershipGuardAndOpen(config, {}, (guarded) =>
          SqlitePersistence.openGuardedStore({
            ...guarded,
            ...(spec.afterwards === "open fails" ? { dbPath: unopenable } : {}),
            prepareOpen: Effect.sync(() => events.push("check")).pipe(
              Effect.andThen(guarded.prepareOpen),
            ),
          }),
        ).pipe(
          Effect.provide(ProcessRunner.layer),
          Effect.provideService(HostProcess.HomeDirectory, config.directory),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(SqlitePersistence.NoCopyOnWriteFlags, flags),
          Effect.provide(
            Logger.layer(
              [
                Logger.make(({ message, logLevel }) => {
                  if (logLevel === "Warn") warnings.push(message);
                }),
              ],
              { mergeWithExisting: false },
            ),
          ),
          // Its own fiber, so an interruption the fake requests ends the start, not the test.
          Effect.forkChild,
          Effect.flatMap(Fiber.await),
        );

        assert.deepEqual(events, spec.events);
        assert.equal(flag, spec.flagAfter);
        assert.equal(warnings.length > 0, spec.warned ?? false);
        if (spec.afterwards === "interrupted on mark") {
          assert.isTrue(Exit.hasInterrupts(started));
          assert.isFalse(NodeFS.existsSync(config.dbPath));
        } else if (spec.afterwards === "open fails") {
          assert.isTrue(Exit.isFailure(started));
          assert.isFalse(NodeFS.existsSync(config.dbPath));
        } else if (spec.afterwards === "directory swapped on first read") {
          // Whether the start then opens in the new directory is the guard's call, not the mark's.
          assert.isFalse(NodeFS.existsSync(NodePath.join(swappedAway, "statev2.sqlite")));
        } else if (spec.storeAppears === undefined) {
          assert.isTrue(Exit.isSuccess(started));
        } else {
          // Refused, never opened: the store that appeared is still the empty file.
          assert.isTrue(Exit.isFailure(started));
          assert.include(String(Exit.isFailure(started) ? started.cause : ""), "Refused (changed)");
          assert.equal(NodeFS.statSync(config.dbPath).size, 0);
        }
      }).pipe(Effect.scoped),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate a T3 home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = Math.max(...migrationManifest.map(([id]) => id)) - 1;
      yield* migrateTo(recorded);
      yield* ownT3Home({ validated: true });

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
      }
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("opens a current T3 home once its running server has recorded checking it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home({ validated: true });

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("refuses a T3 home whose owner has not recorded checking its database", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home({ validated: false });
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const before = NodeFS.readFileSync(dbPath);

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );

      assert.instanceOf(opened, SqlitePersistence.DatabaseNotValidatedError);
      assert.deepEqual(NodeFS.readFileSync(dbPath), before);
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );
});

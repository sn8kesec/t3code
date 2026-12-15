// @effect-diagnostics nodeBuiltinImport:off - builds and hashes database files byte for byte.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import * as DatabaseGuard from "./DatabaseGuard.ts";
import { BUILD_MIGRATION_HEAD } from "./databaseMigrationHead.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import {
  generateMigrationHistoryFixture,
  type MigrationHistoryFixtureKind,
} from "./migrationHistory/syntheticFixtures.ts";
import { PINNED_SCHEMA_DIGEST } from "./SchemaManifestPreflight.ts";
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

/** A snapshot directory a killed guard left: made and recorded as the guard does. */
const abandonedSnapshot = (directory: string) => {
  const leftover = NodeFS.mkdtempSync(NodePath.join(directory, DatabaseGuard.SNAPSHOT_PREFIX));
  NodeFS.writeFileSync(NodePath.join(leftover, "store.sqlite"), "partial copy");
  const marker = NodeCrypto.randomUUID();
  NodeFS.writeFileSync(NodePath.join(leftover, DatabaseGuard.SNAPSHOT_MARKER), marker);
  recordSnapshot(directory, leftover, marker);
  return leftover;
};

/** Records `snapshot` with its current dev/ino, replacing any entry of the same name. */
const recordSnapshot = (directory: string, snapshot: string, marker: string) => {
  const recordPath = NodePath.join(directory, DatabaseGuard.SNAPSHOT_RECORD);
  const name = NodePath.basename(snapshot);
  const entries: Array<{ readonly name: string }> = NodeFS.existsSync(recordPath)
    ? JSON.parse(NodeFS.readFileSync(recordPath, "utf8"))
    : [];
  const { dev, ino } = NodeFS.lstatSync(snapshot, { bigint: true });
  NodeFS.writeFileSync(
    recordPath,
    JSON.stringify([
      ...entries.filter((entry) => entry.name !== name),
      { name, dev: String(dev), ino: String(ino), marker },
    ]),
  );
};

type AutoVacuum = "NONE" | "INCREMENTAL";
const AUTO_VACUUM_MODES = ["NONE", "INCREMENTAL"] as const;

/** Rewrites `file` in `mode`; VACUUM is what changes it from NONE. */
const setAutoVacuum = (file: string, mode: AutoVacuum) => {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    db.exec(`PRAGMA journal_mode = DELETE; PRAGMA auto_vacuum = ${mode}; VACUUM;`);
    assert.equal(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum, mode === "NONE" ? 0 : 2);
  } finally {
    db.close();
  }
};

const autoVacuumOf = (file: string) => {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum;
  } finally {
    db.close();
  }
};

/** A legacy V1 database migrated through `through`, then `change` committed only to its WAL. */
const frozenLegacy = Effect.fn("test.frozenLegacy")(function* (
  directory: string,
  through: number,
  change: string,
  autoVacuum: AutoVacuum = "NONE",
) {
  const fs = yield* FileSystem.FileSystem;
  const source = NodePath.join(yield* fs.makeTempDirectoryScoped(), "live.sqlite");
  yield* migratedStore(source, through);
  setAutoVacuum(source, autoVacuum);
  const db = new NodeSqlite.DatabaseSync(source);
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    db.exec(change);
    NodeFS.copyFileSync(source, NodePath.join(directory, "state.sqlite"));
    NodeFS.copyFileSync(`${source}-wal`, NodePath.join(directory, "state.sqlite-wal"));
  } finally {
    db.close();
  }
});

const markerWrites = vi.hoisted(() => ({
  fail: undefined as Error | undefined,
  // Another writer's marker, there before the guard's exclusive create.
  preexisting: undefined as string | undefined,
}));
// As on Windows, which has no O_NOFOLLOW.
const openFlags = vi.hoisted(() => ({ noFollow: true }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFS>();
  const writeFileSync: typeof actual.writeFileSync = (file, ...rest) => {
    if (String(file).endsWith("schema-guard-marker")) {
      if (markerWrites.preexisting !== undefined) {
        actual.writeFileSync(file, markerWrites.preexisting);
        throw Object.assign(new Error("file already exists"), { code: "EEXIST" });
      }
      if (markerWrites.fail !== undefined) throw markerWrites.fail;
    }
    return actual.writeFileSync(file, ...rest);
  };
  // A copy: the real constants are frozen, and a Proxy may not hide a frozen property.
  const constants = new Proxy(
    { ...actual.constants },
    {
      get: (target, key) =>
        key === "O_NOFOLLOW" && !openFlags.noFollow ? undefined : Reflect.get(target, key),
    },
  );
  return { ...actual, constants, writeFileSync };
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

  it.effect.each([
    ["old-.22", "known-upgradable"],
    ["unknown", "unknown"],
    ["future", "future"],
  ] as const)(
    "refuses %s closed cleanly in WAL mode as %s, as in rollback mode",
    ([kind, classification]) =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        yield* generated(kind)(directory);
        // Closed cleanly, a WAL-mode store keeps a WAL header and no -wal beside it.
        const db = new NodeSqlite.DatabaseSync(storeIn(directory));
        db.exec("PRAGMA journal_mode = WAL");
        db.close();
        assert.match(fileState(directory)[STORE] ?? "", /^2,2:/);
        assert.isFalse(NodeFS.existsSync(`${storeIn(directory)}-wal`));
        yield* expectRefused(directory, classification);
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
        // The snapshot holds the store and its WAL, and reading them makes no -shm or -journal.
        const listings: Array<ReadonlyArray<string>> = [];
        const list = (snapshotDirectory: string) =>
          Effect.sync(() => listings.push(NodeFS.readdirSync(snapshotDirectory).toSorted()));
        yield* expectRefused(directory, name === "migration 130" ? "future" : "drift", {
          afterSnapshot: list,
          afterRead: list,
        });
        assert.deepEqual(listings, [
          [DatabaseGuard.SNAPSHOT_MARKER, "store.sqlite", "store.sqlite-wal"],
          [DatabaseGuard.SNAPSHOT_MARKER, "store.sqlite"],
        ]);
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

  it.effect("checks a read-only store and WAL, whose copies it opens writable", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* frozenPair(directory, WAL_ROWS);
      for (const file of [storeIn(directory), `${storeIn(directory)}-wal`]) {
        NodeFS.chmodSync(file, 0o444);
      }
      const before = fileState(directory);
      const guarded = yield* guardAndPrepare(directory);
      assert.equal(guarded.kind, "current");
      assert.deepEqual(fileState(directory), before);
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
        copyMode: "copy",
        copyFile: () =>
          Promise.reject(Object.assign(new Error("no space left on device"), { code: "ENOSPC" })),
      });
    }),
  );

  it.effect("names the space a full copy needs before it starts one", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* frozenPair(directory, WAL_ROWS);
      const needed =
        NodeFS.statSync(storeIn(directory)).size +
        NodeFS.statSync(`${storeIn(directory)}-wal`).size;
      let copies = 0;
      const failure = yield* expectRefused(directory, "insufficient-space", {
        copyMode: "copy",
        freeBytes: async () => 4096n,
        copyFile: async () => {
          copies += 1;
        },
      });
      assert.include(failure.message, `needs ${needed} bytes and 4096 bytes are free`);
      assert.equal(copies, 0);
    }),
  );

  it.effect("on macOS checks the space before cloning, since cp -c may copy in full", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* frozenPair(directory, WAL_ROWS);
      const failure = yield* expectRefused(directory, "insufficient-space", {
        freeBytes: async () => 4096n,
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin"));
      assert.include(failure.message, "4096 bytes are free");
    }),
  );

  it.effect.each([
    ["the main file of a current store", ""],
    ["the WAL of a current store", "-wal"],
  ] as const)("refuses a second hard link to %s", ([, suffix]) =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* frozenPair(directory, WAL_ROWS);
      NodeFS.linkSync(`${storeIn(directory)}${suffix}`, NodePath.join(directory, "other.sqlite"));
      const failure = yield* expectRefused(directory, "aliased");
      assert.include(failure.message, `${storeIn(directory)}${suffix} has 2 hard links`);
    }),
  );

  it.effect("refuses a second hard link, even with only WAL drift behind the other name", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* frozenPair(directory, WAL_DRIFTS["extra column"]);
      const other = NodePath.join(directory, "other.sqlite");
      NodeFS.renameSync(storeIn(directory), other);
      NodeFS.renameSync(`${storeIn(directory)}-wal`, `${other}-wal`);
      NodeFS.linkSync(other, storeIn(directory));
      const failure = yield* expectRefused(directory, "aliased");
      assert.include(failure.message, "2 hard links");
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
    ["an -shm appears", (store: string) => NodeFS.writeFileSync(`${store}-shm`, "")],
    [
      "the -shm becomes a symbolic link",
      (store: string) => {
        NodeFS.unlinkSync(`${store}-shm`);
        NodeFS.symlinkSync("elsewhere-shm", `${store}-shm`);
      },
    ],
    [
      "a second name is linked to the main file",
      (store: string) => NodeFS.linkSync(store, `${store}.other`),
    ],
  ])("fails closed when %s between the copy and the open", ([name, change]) =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      if (name === "a WAL is created") yield* migratedStore(storeIn(directory));
      else yield* frozenPair(directory, WAL_ROWS);
      if (name === "the -shm becomes a symbolic link") {
        NodeFS.writeFileSync(`${storeIn(directory)}-shm`, "shared memory");
      }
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
      abandonedSnapshot(directory);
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

  it.effect.each([["current"], ["future"]] as const)(
    "removes only the snapshots it recorded, and only under ownership (%s store)",
    ([store]) =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        if (store === "current") yield* migratedStore(storeIn(directory));
        else yield* generated("future")(directory);
        const abandoned = abandonedSnapshot(directory);
        const prefixed = (rest: string) =>
          NodePath.join(directory, `${DatabaseGuard.SNAPSHOT_PREFIX}${rest}`);
        // Never recorded: another program's entries that share the prefix, one with the old marker.
        const notes = prefixed("notes.txt");
        NodeFS.writeFileSync(notes, "someone else's");
        const backup = prefixed("backup");
        NodeFS.mkdirSync(backup, { mode: 0o700 });
        NodeFS.writeFileSync(NodePath.join(backup, "notes.txt"), "someone else's");
        const nested = prefixed("Nm4Rk8");
        NodeFS.mkdirSync(NodePath.join(nested, "inner"), { mode: 0o700, recursive: true });
        NodeFS.writeFileSync(NodePath.join(nested, "schema-guard-snapshot"), "");
        // Recorded, but no longer the directory the guard made, or not private. A replacement
        // gets the recorded dev/ino, as when the filesystem reuses an inode; only its marker differs.
        const replaced = abandonedSnapshot(directory);
        NodeFS.rmSync(replaced, { recursive: true });
        NodeFS.mkdirSync(replaced, { mode: 0o700 });
        NodeFS.writeFileSync(NodePath.join(replaced, "notes.txt"), "made since");
        recordSnapshot(directory, replaced, NodeCrypto.randomUUID());
        const remarked = abandonedSnapshot(directory);
        NodeFS.rmSync(remarked, { recursive: true });
        NodeFS.mkdirSync(remarked, { mode: 0o700 });
        NodeFS.writeFileSync(NodePath.join(remarked, DatabaseGuard.SNAPSHOT_MARKER), "another");
        recordSnapshot(directory, remarked, NodeCrypto.randomUUID());
        const shared = abandonedSnapshot(directory);
        NodeFS.chmodSync(shared, 0o755);
        const target = abandonedSnapshot(directory);
        const linked = prefixed("Lk3Mn9");
        NodeFS.symlinkSync(target, linked);
        recordSnapshot(
          directory,
          linked,
          NodeFS.readFileSync(NodePath.join(target, DatabaseGuard.SNAPSHOT_MARKER), "utf8"),
        );
        const unexpected = abandonedSnapshot(directory);
        NodeFS.writeFileSync(NodePath.join(unexpected, "notes.txt"), "someone else's");
        const recordPath = NodePath.join(directory, DatabaseGuard.SNAPSHOT_RECORD);
        const kept = [
          NodePath.join(unexpected, "notes.txt"),
          NodePath.join(unexpected, "store.sqlite"),
          notes,
          backup,
          nested,
          NodePath.join(nested, "inner"),
          NodePath.join(replaced, "notes.txt"),
          NodePath.join(remarked, DatabaseGuard.SNAPSHOT_MARKER),
          shared,
        ];

        // The update preflight reads without ownership, so it removes and records nothing.
        const recordBefore = NodeFS.readFileSync(recordPath, "utf8");
        yield* Effect.exit(DatabaseGuard.checkStoreWithoutOwnership(storeIn(directory)));
        assert.isTrue(NodeFS.existsSync(abandoned));
        assert.equal(NodeFS.readFileSync(recordPath, "utf8"), recordBefore);

        const result = yield* Effect.exit(guardAndPrepare(directory));
        assert.equal(Exit.isSuccess(result), store === "current");
        assert.isFalse(NodeFS.existsSync(abandoned));
        assert.isFalse(NodeFS.existsSync(target));
        // The link's target was a recorded snapshot of its own; the link itself stays.
        for (const entry of [...kept, linked]) {
          assert.isDefined(NodeFS.lstatSync(entry, { throwIfNoEntry: false }), entry);
        }
        // Each directory it kept stays listed; only those removed leave the record.
        const listed: Array<{ readonly name: string }> = JSON.parse(
          NodeFS.readFileSync(recordPath, "utf8"),
        );
        assert.sameMembers(
          listed.map((entry) => entry.name),
          [replaced, remarked, shared, linked, unexpected].map((entry) => NodePath.basename(entry)),
        );
      }),
  );

  it.effect.each([
    ["invalid JSON", (record: string) => NodeFS.writeFileSync(record, "{not json")],
    ["another format", (record: string) => NodeFS.writeFileSync(record, `{"snapshots":[]}`)],
    [
      "an entry outside the folder",
      (record: string) =>
        NodeFS.writeFileSync(
          record,
          JSON.stringify([{ name: "../elsewhere", dev: "1", ino: "2", marker: "m" }]),
        ),
    ],
    [
      "a symlink",
      (record: string) => {
        const target = `${NodePath.dirname(record)}/notes.json`;
        NodeFS.writeFileSync(target, "[]");
        NodeFS.symlinkSync(target, record);
      },
    ],
    [
      "a hard link",
      (record: string) => {
        NodeFS.writeFileSync(record, "[]");
        NodeFS.linkSync(record, `${NodePath.dirname(record)}/notes.json`);
      },
    ],
    ["a directory", (record: string) => NodeFS.mkdirSync(record)],
  ] as const)("keeps a snapshot record that is %s, and refuses", ([, make]) =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(storeIn(directory));
      const abandoned = abandonedSnapshot(directory);
      const recordPath = NodePath.join(directory, DatabaseGuard.SNAPSHOT_RECORD);
      NodeFS.rmSync(recordPath);
      make(recordPath);
      const recordBefore = NodeFS.lstatSync(recordPath, { bigint: true });

      const refused = yield* expectRefused(directory, "snapshot-record");
      assert.include(refused.message, recordPath);
      assert.include(refused.message, "Move it aside and retry");
      const recordAfter = NodeFS.lstatSync(recordPath, { bigint: true });
      assert.deepEqual(
        [recordAfter.ino, recordAfter.nlink, recordAfter.mtimeNs],
        [recordBefore.ino, recordBefore.nlink, recordBefore.mtimeNs],
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(abandoned, "store.sqlite")));
    }),
  );

  it.effect("never writes through a snapshot record swapped for a link during the check", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(storeIn(directory));
      const recordPath = NodePath.join(directory, DatabaseGuard.SNAPSHOT_RECORD);
      const target = NodePath.join(directory, "notes.json");
      NodeFS.writeFileSync(target, "someone else's");
      yield* guardAndPrepare(directory, {
        afterSnapshot: () =>
          Effect.sync(() => {
            NodeFS.rmSync(recordPath);
            NodeFS.symlinkSync(target, recordPath);
          }),
      });
      assert.equal(NodeFS.readFileSync(target, "utf8"), "someone else's");
      assert.isTrue(NodeFS.lstatSync(recordPath).isSymbolicLink());
    }),
  );

  it.effect.each([["owned"], ["unowned"]] as const)(
    "leaves a snapshot directory replaced during the check (%s)",
    ([ownership]) =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        yield* migratedStore(storeIn(directory));
        let snapshot = "";
        const moved = NodePath.join(directory, "moved-aside");
        const options: DatabaseGuard.GuardOptions = {
          afterSnapshot: (snapshotDirectory) =>
            Effect.sync(() => {
              snapshot = snapshotDirectory;
              NodeFS.renameSync(snapshotDirectory, moved);
              NodeFS.mkdirSync(snapshotDirectory, { mode: 0o700 });
              NodeFS.copyFileSync(
                NodePath.join(moved, DatabaseGuard.SNAPSHOT_MARKER),
                NodePath.join(snapshotDirectory, DatabaseGuard.SNAPSHOT_MARKER),
              );
              NodeFS.writeFileSync(NodePath.join(snapshotDirectory, "store.sqlite"), "theirs");
            }),
        };
        yield* Effect.exit(
          ownership === "owned"
            ? guardAndPrepare(directory, options).pipe(Effect.asVoid)
            : DatabaseGuard.checkStoreWithoutOwnership(storeIn(directory), options).pipe(
                Effect.asVoid,
              ),
        );
        assert.equal(
          NodeFS.readFileSync(NodePath.join(snapshot, "store.sqlite"), "utf8"),
          "theirs",
        );
        assert.isTrue(NodeFS.existsSync(moved));
      }),
  );

  it.effect.each([["owned"], ["unowned"]] as const)(
    "keeps its own snapshot directory once it holds a file it did not make (%s)",
    ([ownership]) =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        yield* migratedStore(storeIn(directory));
        let snapshot = "";
        const options: DatabaseGuard.GuardOptions = {
          afterSnapshot: (snapshotDirectory) =>
            Effect.sync(() => {
              snapshot = snapshotDirectory;
              NodeFS.writeFileSync(NodePath.join(snapshotDirectory, "notes.txt"), "theirs");
            }),
        };
        yield* ownership === "owned"
          ? guardAndPrepare(directory, options).pipe(Effect.asVoid)
          : DatabaseGuard.checkStoreWithoutOwnership(storeIn(directory), options).pipe(
              Effect.asVoid,
            );
        assert.equal(NodeFS.readFileSync(NodePath.join(snapshot, "notes.txt"), "utf8"), "theirs");
        // Kept, and an owner keeps it listed; the preflight records nothing.
        const recordPath = NodePath.join(directory, DatabaseGuard.SNAPSHOT_RECORD);
        assert.deepEqual(
          NodeFS.existsSync(recordPath)
            ? JSON.parse(NodeFS.readFileSync(recordPath, "utf8")).map(
                (entry: { readonly name: string }) => entry.name,
              )
            : [],
          ownership === "owned" ? [NodePath.basename(snapshot)] : [],
        );
      }),
  );

  it.effect("refuses the V1 import before publishing when a companion appears during it", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const legacy = NodePath.join(directory, "state.sqlite");
      yield* migratedStore(legacy, 54);
      const wal = `${storeIn(directory)}-wal`;
      const refused = yield* Effect.flip(
        guardAndPrepare(directory, {
          copyMode: "copy",
          copyFile: async (source, target, mode) => {
            await NodeFSP.copyFile(source, target, mode);
            // The import's own copy of V1: another program starts a log beside the store.
            if (NodePath.basename(target) === "source.sqlite") NodeFS.writeFileSync(wal, "theirs");
          },
        }),
      );
      assert.instanceOf(refused, DatabaseGuard.DatabaseGuardRefusedError);
      assert.equal(refused.classification, "changed");
      assert.isFalse(NodeFS.existsSync(storeIn(directory)));
      assert.equal(NodeFS.readFileSync(wal, "utf8"), "theirs");
    }),
  );

  it.effect.each([
    ["win32", true],
    ["darwin", false],
  ] as const)("on %s, a recorded snapshot that is not 0700 is removed: %s", ([platform, removed]) =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(storeIn(directory));
      const abandoned = abandonedSnapshot(directory);
      // As Windows reports any directory.
      NodeFS.chmodSync(abandoned, 0o777);
      yield* guardAndPrepare(directory).pipe(Effect.provideService(HostProcess.Platform, platform));
      assert.equal(!NodeFS.existsSync(abandoned), removed);
      const recordPath = NodePath.join(directory, DatabaseGuard.SNAPSHOT_RECORD);
      // A kept directory stays listed.
      assert.equal(NodeFS.existsSync(recordPath), !removed);
    }),
  );

  it.effect("without O_NOFOLLOW, as on Windows, keeps a snapshot record that is a symlink", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(storeIn(directory));
      const recordPath = NodePath.join(directory, DatabaseGuard.SNAPSHOT_RECORD);
      const target = NodePath.join(directory, "notes.json");
      NodeFS.writeFileSync(target, "[]");
      NodeFS.symlinkSync(target, recordPath);
      openFlags.noFollow = false;
      const refused = yield* expectRefused(directory, "snapshot-record").pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.ensuring(
          Effect.sync(() => {
            openFlags.noFollow = true;
          }),
        ),
      );
      assert.include(refused.message, recordPath);
      assert.isTrue(NodeFS.lstatSync(recordPath).isSymbolicLink());
      assert.equal(NodeFS.readFileSync(target, "utf8"), "[]");
    }),
  );

  it.effect("leaves a marker it did not write when its exclusive create finds one", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(NodePath.join(directory, "state.sqlite"), 54);
      const outcome = yield* Effect.exit(
        guardAndPrepare(directory, {
          // The guard's own check has its marker; the import's directory is next.
          afterSnapshot: () =>
            Effect.sync(() => {
              markerWrites.preexisting = "theirs";
            }),
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              markerWrites.preexisting = undefined;
            }),
          ),
        ),
      );
      assert.isTrue(Exit.isFailure(outcome));
      const left = NodeFS.readdirSync(directory).filter((entry) =>
        entry.startsWith(DatabaseGuard.SNAPSHOT_PREFIX),
      );
      assert.lengthOf(left, 1);
      assert.equal(
        NodeFS.readFileSync(
          NodePath.join(directory, left[0] ?? "", DatabaseGuard.SNAPSHOT_MARKER),
          "utf8",
        ),
        "theirs",
      );
    }),
  );

  it.effect.each([
    ["a companion appears", "withdrawn"],
    ["the check itself fails", "withdrawn"],
    ["another database replaces it", "kept"],
  ] as const)("after the V1 import publishes, when %s, the store is %s", ([event, expected]) =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(NodePath.join(directory, "state.sqlite"), 54);
      const store = storeIn(directory);
      const replacement = "a database someone else put there";
      const afterPublish = Effect.gen(function* () {
        if (event === "a companion appears") {
          NodeFS.writeFileSync(`${store}-wal`, "theirs");
        } else if (event === "another database replaces it") {
          NodeFS.renameSync(store, NodePath.join(directory, "ours.sqlite"));
          NodeFS.writeFileSync(store, replacement);
        } else {
          return yield* new DatabaseGuard.DatabaseGuardRefusedError({
            dbPath: store,
            classification: "unknown",
            variant: null,
            reasons: [`${store} could not be read (EIO)`],
          });
        }
      });
      const refused = yield* Effect.flip(guardAndPrepare(directory, { afterPublish }));
      assert.instanceOf(refused, DatabaseGuard.DatabaseGuardRefusedError);
      assert.equal(
        refused.classification,
        event === "the check itself fails" ? "unknown" : "changed",
      );
      if (expected === "withdrawn") assert.isFalse(NodeFS.existsSync(store));
      else assert.equal(NodeFS.readFileSync(store, "utf8"), replacement);
    }),
  );

  it.effect("fails the V1 import cleanly when its directory's marker cannot be written", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      yield* migratedStore(NodePath.join(directory, "state.sqlite"), 54);
      const outcome = yield* Effect.exit(
        guardAndPrepare(directory, {
          // The guard's own check has written its marker; the import's is next.
          afterSnapshot: () =>
            Effect.sync(() => {
              markerWrites.fail = Object.assign(new Error("no space left on device"), {
                code: "ENOSPC",
              });
            }),
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              markerWrites.fail = undefined;
            }),
          ),
        ),
      );
      assert.isTrue(Exit.isFailure(outcome));
      if (Exit.isFailure(outcome)) {
        assert.isFalse(Cause.hasDies(outcome.cause), Cause.pretty(outcome.cause));
        assert.isTrue(
          Cause.prettyErrors(outcome.cause).some((error) => error.name === "V2DatabaseImportError"),
          Cause.pretty(outcome.cause),
        );
      }
      assert.deepEqual(
        NodeFS.readdirSync(directory).filter((entry) =>
          entry.startsWith(DatabaseGuard.SNAPSHOT_PREFIX),
        ),
        [],
      );
      assert.isFalse(NodeFS.existsSync(storeIn(directory)));
    }),
  );

  it.effect.each(AUTO_VACUUM_MODES)(
    "imports a read-only V1 database with WAL-only rows (auto_vacuum %s)",
    (autoVacuum) =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        yield* frozenLegacy(
          directory,
          30,
          `INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES ('read-only', 'Read-only V1 project', '/tmp/v1', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          autoVacuum,
        );
        const files = ["state.sqlite", "state.sqlite-wal"].map((name) =>
          NodePath.join(directory, name),
        );
        for (const file of files) NodeFS.chmodSync(file, 0o400);
        const before = files.map((file) => NodeFS.readFileSync(file));
        assert.equal((yield* guardAndPrepare(directory)).kind, "import-v1");
        assert.equal((yield* guardAndPrepare(directory)).kind, "current");
        assert.deepEqual(
          files.map((file) => NodeFS.readFileSync(file)),
          before,
        );
        for (const file of files) assert.equal(NodeFS.statSync(file).mode & 0o777, 0o400);
      }),
  );

  it.effect.each(AUTO_VACUUM_MODES)(
    "imports an older V1 history with WAL-only rows, never opening the original (auto_vacuum %s)",
    (autoVacuum) =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        yield* frozenLegacy(
          directory,
          30,
          `INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES ('wal-only', 'WAL-only V1 project', '/tmp/v1', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          autoVacuum,
        );
        const before = fileState(directory);
        yield* guardAndPrepare(directory);
        const after = fileState(directory);
        for (const name of ["state.sqlite", "state.sqlite-wal"])
          assert.equal(after[name], before[name]);
        assert.isFalse(NodeFS.existsSync(NodePath.join(directory, "state.sqlite-shm")));
        const db = new NodeSqlite.DatabaseSync(storeIn(directory), { readOnly: true });
        try {
          assert.deepEqual(
            db
              .prepare("SELECT title FROM projection_projects")
              .all()
              .map((row) => row.title),
            ["WAL-only V1 project"],
          );
        } finally {
          db.close();
        }
        assert.deepEqual(
          ledgerOf(storeIn(directory)),
          migrationManifest.map(([id]) => id),
        );
        assert.equal(autoVacuumOf(storeIn(directory)), 2);
      }),
  );

  it.effect.each<
    readonly [
      string,
      DatabaseGuard.GuardRefusal,
      (
        legacy: string,
      ) => Effect.Effect<void, Error, FileSystem.FileSystem | Path.Path | Digest.Digest>,
      AutoVacuum,
    ]
  >(
    (
      [
        [
          "a main-123 store",
          "known-upgradable",
          (legacy) => generateMigrationHistoryFixture("main-123", legacy).pipe(Effect.asVoid),
        ],
        ["a V2 store through 60", "not-v1", (legacy) => migratedStore(legacy, 60)],
        ["a partial store through 125", "not-v1", (legacy) => migratedStore(legacy, 125)],
        [
          "a store a newer build migrated",
          "future",
          (legacy) =>
            migratedStore(legacy).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  const db = new NodeSqlite.DatabaseSync(legacy);
                  db.exec(
                    "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (130, 'FromNightly')",
                  );
                  db.close();
                }),
              ),
            ),
        ],
        [
          "a V1 history through 30 with an extra column",
          "unknown",
          (legacy) =>
            migratedStore(legacy, 30).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  const db = new NodeSqlite.DatabaseSync(legacy);
                  db.exec("ALTER TABLE projection_projects ADD COLUMN drift_note TEXT");
                  db.close();
                }),
              ),
            ),
        ],
        [
          "a SQLite file with no tables",
          "empty-schema",
          (legacy) =>
            Effect.sync(() => {
              const db = new NodeSqlite.DatabaseSync(legacy);
              db.exec("PRAGMA user_version = 7");
              db.close();
            }),
        ],
        ["an exact current store", "not-v1", (legacy) => migratedStore(legacy)],
        [
          "a V1 history with a migration this build does not have",
          "unknown",
          (legacy) =>
            migratedStore(legacy, 40).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  const db = new NodeSqlite.DatabaseSync(legacy);
                  db.exec(
                    "UPDATE effect_sql_migrations SET name = 'ForkOnlyMigration' WHERE migration_id = 40",
                  );
                  db.close();
                }),
              ),
            ),
        ],
      ] satisfies ReadonlyArray<
        readonly [
          string,
          DatabaseGuard.GuardRefusal,
          (
            legacy: string,
          ) => Effect.Effect<void, Error, FileSystem.FileSystem | Path.Path | Digest.Digest>,
        ]
      >
    ).flatMap(([name, classification, make]) =>
      AUTO_VACUUM_MODES.map(
        (mode) => [`${name} (auto_vacuum ${mode})`, classification, make, mode] as const,
      ),
    ),
  )("refuses to import %s named state.sqlite, as %s", ([, classification, make, autoVacuum]) =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const legacy = NodePath.join(directory, "state.sqlite");
      yield* make(legacy).pipe(Effect.orDie);
      setAutoVacuum(legacy, autoVacuum);
      const failure = yield* expectRefused(directory, classification);
      assert.equal(failure.dbPath, legacy);
      assert.equal(failure.legacyImportInto, storeIn(directory));
      assert.include(
        failure.message,
        classification === "not-v1"
          ? `${legacy} is not a V1 database`
          : `the V1 database at ${legacy}`,
      );
      assert.notInclude(failure.message, "is a V2 database, not a V1 one");
      assert.include(failure.message, "no V2 database was created");
      // The converter is named only for a history it accepts.
      if (classification === "known-upgradable") {
        assert.include(failure.message, `schema-convert.ts <copy> "${storeIn(directory)}"`);
      } else {
        assert.notInclude(failure.message, "schema-convert");
        assert.include(failure.message, "open it with the T3 Code build that wrote it");
        assert.include(failure.message, "restore a verified backup");
      }
      assert.isFalse(NodeFS.existsSync(storeIn(directory)));
    }),
  );

  it.effect.each([
    ["in the import's recorded directory", true],
    ["in a directory the guard never recorded", false],
  ] as const)(
    "after a crash between the V1 publish and its cleanup, a second name %s",
    ([, recorded]) =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        yield* migratedStore(NodePath.join(directory, "state.sqlite"), 52);
        yield* guardAndPrepare(directory);
        // What a crash right after the link leaves: the import's directory, still holding the
        // published store under its private name.
        const work = NodeFS.mkdtempSync(NodePath.join(directory, DatabaseGuard.SNAPSHOT_PREFIX));
        NodeFS.writeFileSync(NodePath.join(work, "source.sqlite"), "private V1 copy");
        NodeFS.linkSync(storeIn(directory), NodePath.join(work, "snapshot.sqlite"));
        if (recorded) {
          const marker = NodeCrypto.randomUUID();
          NodeFS.writeFileSync(NodePath.join(work, DatabaseGuard.SNAPSHOT_MARKER), marker);
          recordSnapshot(directory, work, marker);
        }
        assert.equal(NodeFS.statSync(storeIn(directory)).nlink, 2);
        if (recorded) {
          assert.equal((yield* guardAndPrepare(directory)).kind, "current");
          assert.isFalse(NodeFS.existsSync(work));
          assert.equal(NodeFS.statSync(storeIn(directory)).nlink, 1);
        } else {
          const failure = yield* expectRefused(directory, "aliased");
          assert.include(failure.message, "2 hard links");
          assert.isTrue(NodeFS.existsSync(work));
        }
      }),
  );

  it.effect("imports V1 only after the guard, and the published store passes it", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const legacy = NodePath.join(directory, "state.sqlite");
      yield* migratedStore(legacy, 54);
      const legacyBytes = NodeFS.readFileSync(legacy);
      // Import-named directories this guard never recorded, as an older build or a user left them.
      const unrecorded = [".v2-import-ABC123", ".v2-import-ABC1234", ".schema-guard-Import"];
      for (const name of unrecorded) {
        NodeFS.mkdirSync(NodePath.join(directory, name));
        NodeFS.writeFileSync(NodePath.join(directory, name, "keep"), "someone else's");
      }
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
      assert.equal(NodeFS.statSync(storeIn(directory)).nlink, 1);
      for (const name of unrecorded) {
        assert.isTrue(NodeFS.existsSync(NodePath.join(directory, name, "keep")), name);
      }
      // The import's own directory is gone, and nothing is left recorded.
      assert.deepEqual(
        NodeFS.readdirSync(directory).filter(
          (entry) => entry.startsWith(DatabaseGuard.SNAPSHOT_PREFIX) && !unrecorded.includes(entry),
        ),
        [],
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(directory, DatabaseGuard.SNAPSHOT_RECORD)));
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
        const leftover = abandonedSnapshot(NodePath.dirname(config.dbPath));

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

  it.effect("leaves a recorded snapshot when killed mid-check, which the next owner removes", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(layerHome(directory)));
      yield* migratedStore(config.dbPath);
      const userdata = NodePath.dirname(config.dbPath);
      const home = yield* makeCase();
      // A real process, so the crash is a SIGKILL that runs no finalizer.
      const script = `
        import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
        import * as NodeServices from "@effect/platform-node/NodeServices";
        import * as HostProcess from "@t3tools/shared/HostProcess";
        import * as Effect from "effect/Effect";
        import * as Layer from "effect/Layer";
        const DatabaseGuard = await import(${JSON.stringify(new URL("./DatabaseGuard.ts", import.meta.url).href)});
        const ProcessRunner = await import(${JSON.stringify(new URL("../processRunner.ts", import.meta.url).href)});
        const check = DatabaseGuard.acquireOwnershipAndGuard(${JSON.stringify({ dbPath: config.dbPath, serverRuntimeStatePath: config.serverRuntimeStatePath })}, {
          afterSnapshot: () => Effect.sync(() => process.stdout.write("in-check\\n")).pipe(Effect.andThen(Effect.never)),
        });
        Effect.runFork(check.pipe(
          Effect.scoped,
          Effect.provide(ProcessRunner.layer),
          Effect.provideService(HostProcess.HomeDirectory, ${JSON.stringify(home)}),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ));
      `;
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["--input-type=module", "-e", script],
        {
          cwd: NodePath.resolve(import.meta.dirname, "../.."),
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      const exited = new Promise((resolve) => child.once("exit", resolve));
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => {
          child.kill("SIGKILL");
          return exited;
        }),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            let output = "";
            child.stdout.on("data", (chunk) => {
              output += chunk;
              if (output.includes("in-check")) resolve();
            });
            child.once("exit", (code) => reject(new Error(`exited ${code} before the check`)));
          }),
      );
      const snapshots = () =>
        NodeFS.readdirSync(userdata).filter((entry) =>
          entry.startsWith(DatabaseGuard.SNAPSHOT_PREFIX),
        );
      const recorded = () =>
        NodeFS.existsSync(NodePath.join(userdata, DatabaseGuard.SNAPSHOT_RECORD))
          ? JSON.parse(
              NodeFS.readFileSync(NodePath.join(userdata, DatabaseGuard.SNAPSHOT_RECORD), "utf8"),
            ).map((entry: { readonly name: string }) => entry.name)
          : [];
      assert.isTrue(ServerOwnership.isServerOwnershipHeld(config.serverRuntimeStatePath));
      const during = snapshots();
      assert.lengthOf(during, 1);
      assert.deepEqual(recorded(), during);

      child.kill("SIGKILL");
      yield* Effect.promise(() => exited);
      assert.isFalse(ServerOwnership.isServerOwnershipHeld(config.serverRuntimeStatePath));
      assert.deepEqual(snapshots(), during);
      assert.deepEqual(recorded(), during);

      const { guarded } = yield* asServer(DatabaseGuard.acquireOwnershipAndGuard(config)).pipe(
        Effect.scoped,
      );
      assert.equal(guarded.kind, "current");
      assert.deepEqual(snapshots(), []);
      assert.isFalse(NodeFS.existsSync(NodePath.join(userdata, DatabaseGuard.SNAPSHOT_RECORD)));
      assert.deepEqual(
        NodeFS.readdirSync(userdata).filter(
          (entry) => entry.startsWith("server-owner.") && entry !== LOCK,
        ),
        [],
      );
    }),
  );

  /** A V1 import's work directory a crash left recorded, holding its copy and a VACUUM spill. */
  const leftImportDirectory = (userdata: string) => {
    const path = NodeFS.mkdtempSync(NodePath.join(userdata, DatabaseGuard.SNAPSHOT_PREFIX));
    const marker = NodeCrypto.randomBytes(16).toString("hex");
    NodeFS.writeFileSync(NodePath.join(path, DatabaseGuard.SNAPSHOT_MARKER), marker, {
      mode: 0o600,
    });
    NodeFS.writeFileSync(NodePath.join(path, "source.sqlite"), "copy");
    NodeFS.writeFileSync(NodePath.join(path, "etilqs_5f0c1e2d3a4b"), "spill");
    const { dev, ino } = NodeFS.lstatSync(path, { bigint: true });
    NodeFS.writeFileSync(
      NodePath.join(userdata, DatabaseGuard.SNAPSHOT_RECORD),
      JSON.stringify([
        { name: NodePath.basename(path), dev: String(dev), ino: String(ino), marker },
      ]),
      { mode: 0o600 },
    );
    return path;
  };

  it.effect("removes a recorded import directory a crash left with a VACUUM spill in it", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(layerHome(directory)));
      yield* migratedStore(config.dbPath);
      const userdata = NodePath.dirname(config.dbPath);
      const left = leftImportDirectory(userdata);

      const { guarded } = yield* asServer(DatabaseGuard.acquireOwnershipAndGuard(config)).pipe(
        Effect.scoped,
      );
      assert.equal(guarded.kind, "current");
      assert.isFalse(NodeFS.existsSync(left));
      assert.isFalse(NodeFS.existsSync(NodePath.join(userdata, DatabaseGuard.SNAPSHOT_RECORD)));
    }),
  );

  it.effect(
    "keeps a recorded directory whose file is busy, without a warning, and retries it",
    () =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(layerHome(directory)));
        yield* migratedStore(config.dbPath);
        const userdata = NodePath.dirname(config.dbPath);
        const left = leftImportDirectory(userdata);
        const record = NodeFS.readFileSync(NodePath.join(userdata, DatabaseGuard.SNAPSHOT_RECORD));
        const warnings: Array<unknown> = [];
        // As Windows refuses to remove a file an orphaned VACUUM child still has open.
        const busy = (path: string) => {
          if (/etilqs_/.test(path)) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          NodeFS.rmSync(path, { force: true });
        };

        yield* asServer(DatabaseGuard.acquireOwnershipAndGuard(config)).pipe(
          Effect.scoped,
          Effect.provideService(DatabaseGuard.SnapshotFileRemoval, busy),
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
        );
        assert.isTrue(NodeFS.existsSync(NodePath.join(left, DatabaseGuard.SNAPSHOT_MARKER)));
        assert.deepEqual(
          NodeFS.readFileSync(NodePath.join(userdata, DatabaseGuard.SNAPSHOT_RECORD)),
          record,
        );
        assert.deepEqual(warnings, []);

        yield* asServer(DatabaseGuard.acquireOwnershipAndGuard(config)).pipe(Effect.scoped);
        assert.isFalse(NodeFS.existsSync(left));
        assert.isFalse(NodeFS.existsSync(NodePath.join(userdata, DatabaseGuard.SNAPSHOT_RECORD)));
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

  it.effect("keeps ownership until the CLI's connection closes", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(layerHome(directory)));
      yield* migratedStore(config.dbPath);
      const server = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`SELECT 1`;
        // A server starting while the command still has its connection.
        return yield* Effect.flip(
          Effect.scoped(asServer(DatabaseGuard.acquireOwnershipAndGuard(config))),
        );
      }).pipe(Effect.provide(layerCli(directory)));
      assert.equal(server._tag, "ServerAlreadyRunningError");
      // Released with the connection.
      yield* Effect.scoped(asServer(DatabaseGuard.acquireOwnershipAndGuard(config)));
    }),
  );

  it.effect("keeps the lock from another process between the CLI's queries", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(layerHome(directory)));
      yield* migratedStore(config.dbPath);
      const lockPath = NodePath.join(
        NodePath.dirname(config.serverRuntimeStatePath),
        "server-owner.sqlite",
      );
      // A separate process, as another T3 build or a script would take the lock.
      const takeLock = () =>
        NodeChildProcess.execFileSync(
          process.execPath,
          [
            "--no-warnings",
            "-e",
            `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], { timeout: 0 });
            try { db.exec("BEGIN EXCLUSIVE"); db.exec("ROLLBACK"); console.log("taken"); }
            catch (error) { console.log(error.errcode === 5 ? "busy" : String(error)); }
            finally { db.close(); }`,
            lockPath,
          ],
          { encoding: "utf8" },
        ).trim();
      const during = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA user_version`;
        const first = takeLock();
        yield* sql`SELECT count(*) FROM effect_sql_migrations`;
        const second = takeLock();
        yield* sql`SELECT 1`;
        return [first, second];
      }).pipe(Effect.provide(layerCli(directory)));
      assert.deepEqual(during, ["busy", "busy"]);
      assert.equal(takeLock(), "taken");
    }),
  );

  /** A runtime record that names the store as validated, as a server of some build wrote it. */
  const validatedRecord = (
    dbPath: string,
    overrides: { readonly ownerId?: string; readonly manifestDigest?: string } = {},
  ) => {
    const { dev, ino } = NodeFS.statSync(dbPath, { bigint: true });
    return {
      version: 1,
      pid: process.pid,
      host: "127.0.0.1",
      port: 1,
      origin: "http://127.0.0.1:1",
      startedAt: "2026-01-01T00:00:00.000Z",
      ownerId: overrides.ownerId ?? NodeCrypto.randomUUID(),
      validatedDatabase: {
        path: dbPath,
        dev: String(dev),
        ino: String(ino),
        manifestDigest: overrides.manifestDigest ?? PINNED_SCHEMA_DIGEST,
        migrationHead: BUILD_MIGRATION_HEAD,
      },
    };
  };

  it.effect("trusts a validated record only from the live owner and for this build's schema", () =>
    Effect.gen(function* () {
      const directory = yield* makeCase();
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(layerHome(directory)));
      yield* migratedStore(config.dbPath);
      const writeRecord = (record: object) =>
        NodeFS.writeFileSync(config.serverRuntimeStatePath, JSON.stringify(record));
      const cliUnderOtherOwner = Effect.scoped(
        ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath).pipe(
          Effect.andThen(Effect.flip(Effect.void.pipe(Effect.provide(layerCli(directory))))),
        ),
      );
      const holdOwnerLock = (ownerId: string) => {
        const lock = new NodeSqlite.DatabaseSync(
          NodePath.join(
            NodePath.dirname(config.serverRuntimeStatePath),
            `server-owner.${ownerId}.sqlite`,
          ),
        );
        lock.exec("BEGIN EXCLUSIVE");
        return lock;
      };

      // A newer build validated it against its own schema.
      const ownerId = NodeCrypto.randomUUID();
      const lock = holdOwnerLock(ownerId);
      writeRecord(validatedRecord(config.dbPath, { ownerId, manifestDigest: "a newer schema" }));
      assert.instanceOf(yield* cliUnderOtherOwner, Sqlite.DatabaseNotValidatedError);
      // The same record from this build's schema is trusted.
      writeRecord(validatedRecord(config.dbPath, { ownerId }));
      yield* Effect.scoped(
        ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath).pipe(
          Effect.andThen(Effect.void.pipe(Effect.provide(layerCli(directory)))),
        ),
      );
      lock.close();

      // A crashed owner's record, whose PID (this process) is alive again, names no live owner.
      writeRecord(validatedRecord(config.dbPath, { ownerId }));
      const before = fileState(directory);
      assert.instanceOf(yield* cliUnderOtherOwner, Sqlite.DatabaseNotValidatedError);
      assert.deepEqual(fileState(directory), before);
    }),
  );

  it.effect(
    "distrusts a predecessor's record during the check, and clears it once a start passes",
    () =>
      Effect.gen(function* () {
        const directory = yield* makeCase();
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(layerHome(directory)));
        yield* generateMigrationHistoryFixture("unknown", config.dbPath);
        // The last server crashed after recording this very file, leaving its lock and journal.
        const crashed = validatedRecord(config.dbPath);
        NodeFS.writeFileSync(config.serverRuntimeStatePath, JSON.stringify(crashed));
        const userdata = NodePath.dirname(config.serverRuntimeStatePath);
        const staleLocks = [
          `server-owner.${crashed.ownerId}.sqlite`,
          `server-owner.${crashed.ownerId}.sqlite-journal`,
          `server-owner.${NodeCrypto.randomUUID()}.sqlite-journal`,
        ];
        for (const name of staleLocks) NodeFS.writeFileSync(NodePath.join(userdata, name), "");
        // A refused start leaves them all for the next owner.
        const before = fileState(userdata);
        const refused = yield* Effect.flip(
          Effect.scoped(asServer(DatabaseGuard.acquireOwnershipAndGuard(config))),
        );
        assert.equal(refusalOf(refused), "unknown");
        assert.deepEqual(fileState(userdata), before);

        NodeFS.rmSync(config.dbPath);
        yield* migratedStore(config.dbPath);
        // The record now names this very store, so only the crashed owner's unheld lock rejects it.
        NodeFS.writeFileSync(
          config.serverRuntimeStatePath,
          JSON.stringify(validatedRecord(config.dbPath, { ownerId: crashed.ownerId })),
        );
        const services = yield* Effect.context<
          | FileSystem.FileSystem
          | Path.Path
          | Digest.Digest
          | SecureRandom.SecureRandom
          | ChildProcessSpawner.ChildProcessSpawner
        >();
        const during: Array<unknown> = [];
        const started = yield* asServer(
          DatabaseGuard.acquireOwnershipAndGuard(config, {
            afterSnapshot: () =>
              Effect.gen(function* () {
                const record: unknown = JSON.parse(
                  NodeFS.readFileSync(config.serverRuntimeStatePath, "utf8"),
                );
                during.push(
                  typeof record === "object" && record !== null && "validatedDatabase" in record,
                );
                const cli = yield* Effect.exit(
                  Effect.void.pipe(Effect.provide(layerCli(directory))),
                );
                during.push(
                  Exit.isSuccess(cli)
                    ? "opened"
                    : Cause.prettyErrors(cli.cause)
                        .map((error) => error.name)
                        .join(),
                );
              }).pipe(Effect.orDie, Effect.provide(services)),
          }),
        ).pipe(Effect.scoped, Effect.exit);
        // The record stays until the guard passes, but names no live owner, so no CLI trusts it.
        assert.deepEqual(during, [true, "DatabaseNotValidatedError"]);
        assert.isTrue(Exit.isSuccess(started));
        const record: unknown = JSON.parse(
          NodeFS.readFileSync(config.serverRuntimeStatePath, "utf8"),
        );
        assert.isFalse(
          typeof record === "object" && record !== null && "validatedDatabase" in record,
        );
        const remaining = NodeFS.readdirSync(userdata);
        for (const name of staleLocks) assert.notInclude(remaining, name);
      }),
  );
});

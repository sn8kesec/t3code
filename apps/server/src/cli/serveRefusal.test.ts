// @effect-diagnostics nodeBuiltinImport:off -- Watches the T3 home with the OS file watcher while the CLI runs.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import { Command } from "effect/cli";
import { describe } from "vite-plus/test";

import { makeCli } from "../binCli.ts";
import * as DatabaseGuard from "../persistence/DatabaseGuard.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  generateMigrationHistoryFixture,
  type MigrationHistoryFixtureKind,
} from "../persistence/migrationHistory/syntheticFixtures.ts";

/**
 * While a refused start runs, only these may appear under the T3 home: the empty ownership lock,
 * and the guard's private snapshot of the store with its record, which it removes before exiting.
 * Once it has exited, only the empty lock may remain.
 */
const ALLOWED_DURING_REFUSAL = [
  /^userdata\/server-owner\.sqlite$/,
  /^userdata\/\.schema-guard-[^/]+$/,
  /^userdata\/\.schema-guard-[^/]+\/(schema-guard-marker|store\.sqlite)$/,
  /^userdata\/schema-guard-snapshots\.json(\.[0-9a-f]+\.tmp)?$/,
];
/** Copies of a WAL, allowed only when the guarded file had one when the start began. */
const WAL_COPIES = [/^userdata\/\.schema-guard-[^/]+\/(store|source)\.sqlite-wal$/];
/**
 * The temp file VACUUM spills the import's working copy to, in the import's own work directory.
 * SQLite unlinks it as soon as it opens it, so it has no name at exit or after a crash.
 */
const ALLOWED_IMPORT_VACUUM_SPILL = [/^userdata\/\.schema-guard-[^/]+\/etilqs_[0-9a-f]+$/];
/**
 * A V1 import refused after it ran also has, while it runs, its private copy of V1, the store it
 * migrates, and the store it published and then withdrew. None has a journal beside it.
 */
const ALLOWED_DURING_IMPORT = [
  ...ALLOWED_DURING_REFUSAL,
  ...ALLOWED_IMPORT_VACUUM_SPILL,
  /^userdata\/\.schema-guard-[^/]+\/(source|snapshot)\.sqlite$/,
  /^userdata\/statev2\.sqlite$/,
];
const SNAPSHOT_DIRECTORY = /^userdata\/\.schema-guard-[^/]+$/;
const LOCK = "userdata/server-owner.sqlite";
const CONTROL = ".watch-control-";
const MARKER = DatabaseGuard.SNAPSHOT_MARKER;

const runCli = (args: ReadonlyArray<string>) =>
  Command.runWith(makeCli(), { version: "0.0.0" })(args).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        EffectNodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { T3CODE_TELEMETRY_ENABLED: "false" } }),
        ),
      ),
    ),
  );

const relativeTo = (root: string, file: string) =>
  NodePath.relative(root, file).split(NodePath.sep).join("/");

/** Every entry under `root`, with its type, mode, and each file's hash. */
const treeState = (root: string) => {
  const state: Record<string, string> = {};
  const visit = (directory: string) => {
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      const file = NodePath.join(directory, entry.name);
      const stats = NodeFS.lstatSync(file);
      const mode = (stats.mode & 0o7777).toString(8);
      if (entry.isDirectory()) {
        state[relativeTo(root, file)] = `directory:${mode}`;
        visit(file);
      } else {
        const hash = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file));
        state[relativeTo(root, file)] = `file:${mode}:${stats.size}:${hash.digest("hex")}`;
      }
    }
  };
  visit(root);
  state["."] = `directory:${(NodeFS.statSync(root).mode & 0o7777).toString(8)}`;
  return state;
};

interface Seen {
  readonly sizes: Set<number>;
  readonly modes: Set<number>;
}

/**
 * Records every path the OS watcher reports under `root`. FSEvents and ReadDirectoryChangesW
 * report what a short-lived new directory held; Node's recursive watch on Linux rescans instead
 * and misses short-lived entries, so there each existing directory gets its own inotify watch,
 * which proves direct children only.
 */
const observeTree = (root: string, platform: string) => {
  const seen = new Map<string, Seen>();
  const errors: Array<string> = [];
  const waiters = new Set<() => void>();
  let closing = false;
  const note = (file: string) => {
    const name = relativeTo(root, file);
    let stats: NodeFS.Stats | undefined;
    try {
      stats = NodeFS.lstatSync(file);
    } catch {
      // Already gone; its name is enough.
    }
    const entry = seen.get(name) ?? { sizes: new Set<number>(), modes: new Set<number>() };
    if (stats !== undefined) {
      entry.sizes.add(stats.size);
      if (stats.isDirectory()) entry.modes.add(stats.mode & 0o777);
    }
    seen.set(name, entry);
    for (const waiter of waiters) waiter();
  };
  const watch = (directory: string, recursive: boolean) => {
    const watcher = NodeFS.watch(directory, { recursive }, (_event, name) => {
      if (name !== null) note(NodePath.join(directory, name));
    });
    watcher.on("error", (error) => errors.push(String(error)));
    watcher.on("close", () => {
      if (!closing) errors.push(`the watcher on ${directory} closed early`);
    });
    return watcher;
  };
  const directories = [
    root,
    ...Object.entries(treeState(root))
      .filter(([name, state]) => name !== "." && state.startsWith("directory"))
      .map(([name]) => NodePath.join(root, name)),
  ];
  const watchers =
    platform === "linux" ? directories.map((dir) => watch(dir, false)) : [watch(root, true)];
  // Interrupted, as by a timeout, it removes its waiter.
  const reported = (names: ReadonlyArray<string>) =>
    Effect.callback<void>((resume) => {
      const check = () => {
        if (names.every((name) => seen.has(name))) {
          waiters.delete(check);
          resume(Effect.void);
        }
      };
      waiters.add(check);
      check();
      return Effect.sync(() => waiters.delete(check));
    });
  /**
   * FSEvents starts its stream after fs.watch returns and announces nothing, so probe until the
   * watcher reports one. inotify watches are in place on return, so Linux passes at once.
   */
  const ready = Effect.fn("test.watchReady")(function* () {
    for (let attempt = 0; attempt < 250; attempt++) {
      const probe = NodePath.join(root, `${CONTROL}ready-${attempt}`);
      NodeFS.writeFileSync(probe, "");
      NodeFS.rmSync(probe);
      const reportedProbe = yield* reported([relativeTo(root, probe)]).pipe(
        Effect.timeoutOption("40 millis"),
      );
      if (Option.isSome(reportedProbe)) return;
    }
    return yield* Effect.die(new Error("The watcher never started: coverage unproven"));
  });
  /**
   * A short-lived directory with a -journal file inside, which the watcher must report. Events
   * arrive in order, so once it reports this, it has reported everything before it.
   */
  const control = Effect.fn("test.watchControl")(function* () {
    const directory = NodePath.join(root, `${CONTROL}${NodeCrypto.randomUUID()}`);
    const journal = NodePath.join(directory, "control.sqlite-journal");
    NodeFS.mkdirSync(directory);
    NodeFS.writeFileSync(journal, "x");
    NodeFS.rmSync(journal);
    NodeFS.rmdirSync(directory);
    const expected = [relativeTo(root, directory)];
    if (platform !== "linux") expected.push(relativeTo(root, journal));
    // A watchdog that must never fire: an unreported control fails the test, never passes it.
    yield* reported(expected).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () =>
          Effect.die(
            new Error(`The watcher never reported ${expected.join(", ")}: coverage unproven`),
          ),
      }),
    );
  });
  const close = Effect.sync(() => {
    closing = true;
    for (const watcher of watchers) watcher.close();
  });
  return { seen, errors, waiters, ready, control, close };
};

interface Home {
  readonly root: string;
  readonly userdata: string;
  readonly store: string;
}

type Setup = (home: Home) => Effect.Effect<void, never, Scope.Scope>;

const fixture =
  (kind: MigrationHistoryFixtureKind, name = "statev2.sqlite"): Setup =>
  ({ userdata }) =>
    generateMigrationHistoryFixture(kind, NodePath.join(userdata, name)).pipe(
      Effect.asVoid,
      Effect.provide(NodeServices.layer),
      Effect.orDie,
    );

const migrated = (file: string, through?: number) =>
  runMigrations({ toMigrationInclusive: through }).pipe(
    Effect.provide(Layer.mergeAll(NodeSqliteClient.layer({ filename: file }), NodeServices.layer)),
    Effect.orDie,
  );

/** Closed cleanly, a WAL-mode file keeps a WAL header and no -wal beside it. */
const inWalMode =
  (name: string): Setup =>
  ({ userdata }) =>
    Effect.sync(() => {
      const db = new NodeSqlite.DatabaseSync(NodePath.join(userdata, name));
      db.exec("PRAGMA journal_mode = WAL");
      db.close();
    });

const reclaimRequested: Setup = ({ userdata }) =>
  Effect.sync(() => NodeFS.writeFileSync(NodePath.join(userdata, "reclaim-requested"), "Reclaim"));

const both =
  (...setups: ReadonlyArray<Setup>): Setup =>
  (home) =>
    Effect.forEach(setups, (setup) => setup(home), { discard: true });

/** The snapshot's entries, as the guard's seams see them once it is made and once it was read. */
const SNAPSHOT = [MARKER, "store.sqlite"];
const READ_ONLY_STORE = [SNAPSHOT, SNAPSHOT];

interface Case {
  readonly name: string;
  /** Text the refusal must include. */
  readonly refusal: string;
  readonly setup: Setup;
  /** The seams' listings of the snapshot directory; none when the refusal comes before a copy. */
  readonly snapshot: ReadonlyArray<ReadonlyArray<string>>;
  readonly command?: "serve" | "start";
  /** The file the guard copies first; the store unless the start imports V1. */
  readonly source?: string;
  readonly allowed?: ReadonlyArray<RegExp>;
  /** Files the test itself writes during the start, with their bytes, which the start leaves. */
  readonly writes?: Readonly<Record<string, string>>;
  readonly guard?: (home: Home) => DatabaseGuard.GuardOptions;
}

const CASES: ReadonlyArray<Case> = [
  {
    name: "old-.22",
    refusal: "Refused (known-upgradable)",
    setup: fixture("old-.22"),
    snapshot: READ_ONLY_STORE,
  },
  {
    name: "old-.23",
    refusal: "Refused (known-upgradable)",
    setup: fixture("old-.23"),
    snapshot: READ_ONLY_STORE,
  },
  {
    name: "unknown",
    refusal: "Refused (unknown)",
    setup: fixture("unknown"),
    snapshot: READ_ONLY_STORE,
  },
  {
    name: "partial",
    refusal: "Refused (partial)",
    setup: fixture("partial"),
    snapshot: READ_ONLY_STORE,
  },
  {
    name: "future",
    refusal: "Refused (future)",
    setup: fixture("future"),
    snapshot: READ_ONLY_STORE,
  },
  {
    name: "a store with no schema",
    refusal: "Refused (empty-schema)",
    setup: ({ store }) =>
      Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(store);
        db.exec("PRAGMA user_version = 7");
        db.close();
      }),
    snapshot: READ_ONLY_STORE,
  },
  {
    name: "a rollback journal beside a current store",
    refusal: "Refused (rollback-journal)",
    setup: both(fixture("candidate-129"), ({ store }) =>
      Effect.sync(() => NodeFS.writeFileSync(`${store}-journal`, "journal")),
    ),
    snapshot: [],
  },
  {
    name: "unknown, closed cleanly in WAL mode",
    refusal: "Refused (unknown)",
    setup: both(fixture("unknown"), inWalMode("statev2.sqlite")),
    snapshot: READ_ONLY_STORE,
  },
  {
    name: "a WAL with no store",
    refusal: "Refused (orphan-companion)",
    setup: ({ store }) =>
      Effect.sync(() => NodeFS.writeFileSync(`${store}-wal`, "companion bytes")),
    snapshot: [],
  },
  {
    name: "a drift committed only in the WAL",
    refusal: "Refused (drift)",
    // The main file and WAL copied while the writer still holds them: the WAL is not checkpointed.
    setup: ({ root, store }) =>
      Effect.gen(function* () {
        const live = NodePath.join(root, "live.sqlite");
        yield* migrated(live);
        const db = new NodeSqlite.DatabaseSync(live);
        try {
          db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
          db.exec("ALTER TABLE chief_coordination_supervisors ADD COLUMN drift_note TEXT;");
          NodeFS.copyFileSync(live, store);
          NodeFS.copyFileSync(`${live}-wal`, `${store}-wal`);
        } finally {
          db.close();
        }
      }),
    snapshot: [[...SNAPSHOT, "store.sqlite-wal"], SNAPSHOT],
  },
  {
    name: "a V1 state.sqlite this build cannot import",
    refusal: "Refused (future)",
    source: "state.sqlite",
    setup: fixture("future", "state.sqlite"),
    snapshot: READ_ONLY_STORE,
  },
  {
    name: "unknown, started with t3 start",
    refusal: "Refused (unknown)",
    command: "start",
    setup: fixture("unknown"),
    snapshot: READ_ONLY_STORE,
  },
  {
    name: "unknown, with a Reclaim requested",
    refusal: "Refused (unknown)",
    setup: both(fixture("unknown"), reclaimRequested),
    snapshot: READ_ONLY_STORE,
  },
  {
    name: "a T3 home another process owns, with a Reclaim requested",
    refusal: "while a server is running",
    setup: both(fixture("candidate-129"), reclaimRequested, ({ userdata }) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const owner = new NodeSqlite.DatabaseSync(NodePath.join(userdata, "server-owner.sqlite"));
          owner.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE;");
          return owner;
        }),
        (owner) => Effect.sync(() => owner.close()),
      ),
    ),
    snapshot: [],
  },
  {
    name: "a current store that changes once the check passed",
    refusal: "Refused (changed)",
    setup: fixture("candidate-129"),
    snapshot: READ_ONLY_STORE,
    guard: ({ store }) => ({
      afterCheck: Effect.sync(() => {
        const later = NodeFS.statSync(store).mtimeMs / 1000 + 60;
        NodeFS.utimesSync(store, later, later);
      }),
    }),
  },
  {
    name: "a fresh T3 home whose store appears once the check passed",
    refusal: "Refused (changed)",
    setup: () => Effect.void,
    snapshot: [],
    writes: { "userdata/statev2.sqlite": "" },
    guard: ({ store }) => ({ afterCheck: Effect.sync(() => NodeFS.writeFileSync(store, "")) }),
  },
  {
    name: "a WAL-mode V1 import whose published store gains a companion",
    refusal: "Refused (changed)",
    source: "state.sqlite",
    setup: both(
      ({ userdata }) => migrated(NodePath.join(userdata, "state.sqlite"), 54),
      inWalMode("state.sqlite"),
    ),
    snapshot: READ_ONLY_STORE,
    allowed: ALLOWED_DURING_IMPORT,
    writes: { "userdata/statev2.sqlite-wal": "theirs" },
    guard: ({ store }) => ({
      afterPublish: Effect.sync(() => NodeFS.writeFileSync(`${store}-wal`, "theirs")),
    }),
  },
  {
    name: "a V1 import whose published store gains a companion",
    refusal: "Refused (changed)",
    source: "state.sqlite",
    setup: ({ userdata }) => migrated(NodePath.join(userdata, "state.sqlite"), 54),
    snapshot: READ_ONLY_STORE,
    allowed: ALLOWED_DURING_IMPORT,
    writes: { "userdata/statev2.sqlite-wal": "theirs" },
    guard: ({ store }) => ({
      afterPublish: Effect.sync(() => NodeFS.writeFileSync(`${store}-wal`, "theirs")),
    }),
  },
];

/** What the guard's seams record while its snapshot exists. */
interface SeamRecord {
  readonly listing: ReadonlyArray<string>;
  readonly mode: number;
  readonly lockSize: number;
  /** Each copied file's mode (none on Windows) and SHA-256, as `mode:hash`. */
  readonly copies: Readonly<Record<string, string>>;
  /** New entries under the T3 home outside the allowed set. */
  readonly outside: ReadonlyArray<string>;
}

/**
 * The guard's seams list the snapshot exactly, once made and once read. Between them, FSEvents
 * and ReadDirectoryChangesW also see inside the snapshot; Linux's inotify sees only entries in
 * directories that existed before the start, so there a file made and removed inside it is unseen.
 */
describe("a refused server start", () => {
  it.live.each(CASES.map((spec) => [spec.name, spec] as const))(
    "leaves the T3 home as it found it, but for an empty lock: %s",
    ([, spec]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const platform = yield* HostProcess.Platform;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-serve-" }));
        const baseDir = NodePath.join(root, "home");
        const project = NodePath.join(root, "project");
        const userdata = NodePath.join(baseDir, "userdata");
        const home = { root, userdata, store: NodePath.join(userdata, "statev2.sqlite") };
        const writes = new Set(Object.keys(spec.writes ?? {}));
        NodeFS.mkdirSync(userdata, { recursive: true });
        // Not the 0700 a server sets, so a change of mode shows.
        NodeFS.chmodSync(userdata, 0o755);
        yield* spec.setup(home);
        const before = treeState(baseDir);
        const source = `userdata/${spec.source ?? "statev2.sqlite"}`;
        const allowed = [
          ...(spec.allowed ?? ALLOWED_DURING_REFUSAL),
          ...(before[`${source}-wal`] === undefined ? [] : WAL_COPIES),
        ];
        const hashOf = (state: string | undefined) => state?.split(":")[3];

        const seams: Array<SeamRecord> = [];
        const record = (snapshotDirectory: string) =>
          Effect.sync(() => {
            const now = treeState(baseDir);
            seams.push({
              listing: NodeFS.readdirSync(snapshotDirectory).toSorted(),
              mode: NodeFS.statSync(snapshotDirectory).mode & 0o777,
              lockSize: NodeFS.lstatSync(NodePath.join(baseDir, LOCK)).size,
              copies: Object.fromEntries(
                ["store.sqlite", "store.sqlite-wal"].flatMap((name) => {
                  const state = now[relativeTo(baseDir, NodePath.join(snapshotDirectory, name))];
                  return state === undefined
                    ? []
                    : [
                        [
                          name,
                          `${platform === "win32" ? "" : state.split(":")[1]}:${hashOf(state)}`,
                        ],
                      ];
                }),
              ),
              outside: Object.keys(now).filter(
                (name) => before[name] === undefined && !allowed.some((entry) => entry.test(name)),
              ),
            });
          });
        const guard = { afterSnapshot: record, afterRead: record, ...spec.guard?.(home) };

        const observer = observeTree(baseDir, platform);
        yield* Effect.addFinalizer(() => observer.close);
        yield* observer.ready();
        yield* observer.control();
        // Events arrive in order: what came before the control was the setup's own writes.
        observer.seen.clear();
        const failure = yield* runCli([
          spec.command ?? "serve",
          "--base-dir",
          baseDir,
          "--host",
          "127.0.0.1",
          project,
        ]).pipe(
          Effect.provideService(HostProcess.HomeDirectory, root),
          Effect.provideService(DatabaseGuard.StartGuardOptions, guard),
          Effect.flip,
        );
        yield* observer.control();
        yield* observer.close;

        assert.include(String(failure), spec.refusal);
        // The seams first: they are exact on every platform.
        assert.deepEqual(
          seams.map(({ listing }) => listing),
          spec.snapshot,
        );
        if (spec.snapshot.length > 0) {
          if (platform !== "win32")
            assert.deepEqual(
              seams.map(({ mode }) => mode),
              spec.snapshot.map(() => 0o700),
            );
          assert.deepEqual(
            seams.map(({ lockSize }) => lockSize),
            spec.snapshot.map(() => 0),
          );
          assert.deepEqual(
            seams.flatMap(({ outside }) => outside),
            [],
          );
          // Once made, the snapshot holds the guarded file's bytes, and its WAL's only if it had one.
          assert.deepEqual(
            seams[0]?.copies,
            Object.fromEntries(
              [
                ["store.sqlite", source],
                ["store.sqlite-wal", `${source}-wal`],
              ].flatMap(([name, original]) =>
                before[original ?? ""] === undefined
                  ? []
                  : [
                      [
                        name,
                        `${platform === "win32" ? "" : "600"}:${hashOf(before[original ?? ""])}`,
                      ],
                    ],
              ),
            ),
          );
        }

        assert.deepEqual(observer.errors, []);
        assert.equal(observer.waiters.size, 0);
        const appeared = [...observer.seen.keys()].filter(
          (name) => before[name] === undefined && !name.startsWith(CONTROL) && !writes.has(name),
        );
        assert.deepEqual(
          appeared.filter((name) => !allowed.some((entry) => entry.test(name))),
          [],
        );
        // Supplementary: a mode the watcher caught must be 0700; it may find the directory gone.
        for (const name of appeared) {
          const modes = [...(observer.seen.get(name)?.modes ?? [])];
          if (platform !== "win32" && SNAPSHOT_DIRECTORY.test(name))
            assert.deepEqual(
              modes.filter((mode) => mode !== 0o700),
              [],
            );
        }
        assert.deepEqual(
          [...(observer.seen.get(LOCK)?.sizes ?? [])].filter((size) => size > 0),
          [],
        );

        const after = treeState(baseDir);
        const { [LOCK]: lock, ...rest } = after;
        const { [LOCK]: _lockBefore, ...restBefore } = before;
        assert.match(lock ?? "", /^file:[0-7]+:0:/);
        assert.deepEqual(
          Object.fromEntries(Object.entries(rest).filter(([name]) => !writes.has(name))),
          restBefore,
        );
        for (const [name, bytes] of Object.entries(spec.writes ?? {})) {
          assert.equal(NodeFS.readFileSync(NodePath.join(baseDir, name), "utf8"), bytes);
        }
        assert.isFalse(NodeFS.existsSync(project));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

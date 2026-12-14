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
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Command } from "effect/cli";
import { describe } from "vite-plus/test";

import { makeCli } from "../binCli.ts";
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
const SNAPSHOT_DIRECTORY = /^userdata\/\.schema-guard-[^/]+$/;
const LOCK = "userdata/server-owner.sqlite";
const CONTROL = ".watch-control-";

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
  const reported = (names: ReadonlyArray<string>) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (names.every((name) => seen.has(name))) {
          waiters.delete(check);
          resolve();
        }
      };
      waiters.add(check);
      check();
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
      const reportedProbe = yield* Effect.promise(() => reported([relativeTo(root, probe)])).pipe(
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
    yield* Effect.promise(() => reported(expected)).pipe(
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
  return { seen, errors, ready, control, close };
};

type Setup = (store: string) => Effect.Effect<void>;

const fixture =
  (kind: MigrationHistoryFixtureKind): Setup =>
  (store) =>
    generateMigrationHistoryFixture(kind, store).pipe(
      Effect.asVoid,
      Effect.provide(NodeServices.layer),
      Effect.orDie,
    );

const REFUSALS: ReadonlyArray<readonly [string, string, Setup]> = [
  ["old-.22", "known-upgradable", fixture("old-.22")],
  ["old-.23", "known-upgradable", fixture("old-.23")],
  ["unknown", "unknown", fixture("unknown")],
  ["partial", "partial", fixture("partial")],
  ["future", "future", fixture("future")],
  [
    "a store with no schema",
    "empty-schema",
    (store) =>
      Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(store);
        db.exec("PRAGMA user_version = 7");
        db.close();
      }),
  ],
  [
    "a rollback journal beside a current store",
    "rollback-journal",
    (store) =>
      fixture("candidate-129")(store).pipe(
        Effect.andThen(Effect.sync(() => NodeFS.writeFileSync(`${store}-journal`, "journal"))),
      ),
  ],
  [
    "a WAL with no store",
    "orphan-companion",
    (store) => Effect.sync(() => NodeFS.writeFileSync(`${store}-wal`, "companion bytes")),
  ],
];

describe("t3 serve refused by the database guard", () => {
  it.live.each(REFUSALS)(
    "leaves the T3 home as it found it for %s, but for an empty lock",
    ([, classification, setup]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const platform = yield* HostProcess.Platform;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-serve-" }));
        const baseDir = NodePath.join(root, "home");
        const project = NodePath.join(root, "project");
        NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
        // Not the 0700 a server sets, so a change of mode shows.
        NodeFS.chmodSync(NodePath.join(baseDir, "userdata"), 0o755);
        yield* setup(NodePath.join(baseDir, "userdata", "statev2.sqlite"));
        const before = treeState(baseDir);

        const observer = observeTree(baseDir, platform);
        yield* Effect.addFinalizer(() => observer.close);
        yield* observer.ready();
        yield* observer.control();
        // Events arrive in order: what came before the control was the setup's own writes.
        observer.seen.clear();
        const failure = yield* runCli([
          "serve",
          "--base-dir",
          baseDir,
          "--host",
          "127.0.0.1",
          "--port",
          "47391",
          project,
        ]).pipe(Effect.provideService(HostProcess.HomeDirectory, root), Effect.flip);
        yield* observer.control();
        yield* observer.close;

        assert.include(String(failure), `Refused (${classification})`);
        assert.deepEqual(observer.errors, []);
        const appeared = [...observer.seen.keys()].filter(
          (name) => before[name] === undefined && !name.startsWith(CONTROL),
        );
        assert.deepEqual(
          appeared.filter((name) => !ALLOWED_DURING_REFUSAL.some((allowed) => allowed.test(name))),
          [],
        );
        for (const name of appeared.filter((name) => SNAPSHOT_DIRECTORY.test(name))) {
          const modes = [...(observer.seen.get(name)?.modes ?? [])];
          if (platform !== "win32")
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
        assert.match(lock ?? "", /^file:[0-7]+:0:/);
        assert.deepEqual(rest, before);
        assert.isFalse(NodeFS.existsSync(project));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

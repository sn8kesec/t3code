// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "./Sqlite.ts";
import { runMigrations } from "./Migrations.ts";
import {
  importLegacyDatabase,
  leaveWalMode,
  SnapshotProcessStarted,
  snapshotProcessEnvironment,
  V2DatabaseImportError,
} from "./initializeV2Database.ts";
import { snapshotVacuumSource } from "./snapshotVacuum.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";

it.effect(
  "snapshots V1, imports transcripts lazily, and preserves both databases across switches",
  () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v1-v2-"));
    const sourcePath = NodePath.join(directory, "state.sqlite");
    const destinationPath = NodePath.join(directory, "statev2.sqlite");
    const threadId = ThreadId.make("legacy-thread");
    const seed = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 52 });
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES ('project', 'Project', '/tmp/project', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
      yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at)
      VALUES (${threadId}, 'project', 'V1 thread', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
      for (let index = 0; index < 6; index++) {
        yield* sql`INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
        VALUES (${`message-${index}`}, ${threadId}, ${index % 2 ? "assistant" : "user"}, ${`Text ${index}`}, 0, ${`2026-01-0${index + 1}T00:00:00.000Z`}, ${`2026-01-0${index + 1}T00:00:00.000Z`})`;
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: sourcePath })));

    return Effect.gen(function* () {
      yield* seed;
      const original = NodeFS.readFileSync(sourcePath);
      const config = yield* ServerConfig.ServerConfig;
      // A CLI open: it takes ownership, imports V1 through the guard, and the second open below
      // passes the guard on the published store.
      const layerDatabase = SqlitePersistence.layerCliConfig.pipe(
        Layer.provide(ServerConfig.layer({ ...config, dbPath: destinationPath })),
      );
      const layerStores = Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ).pipe(Layer.provideMerge(layerDatabase));
      const layerSink = EventSink.layer.pipe(Layer.provide(layerStores));
      const layerImporter = LegacyV1ThreadImporter.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(layerStores, layerSink)),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const legacy = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
        yield* legacy.reconcileShells;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const shell = yield* projections.getThreadProjection(threadId);
        assert.equal(shell.thread.id, threadId);
        assert.deepEqual(
          shell.messages.map((message) => message.text),
          ["Text 4", "Text 5"],
        );
        const pending =
          yield* sql`SELECT transcript_imported_at FROM orchestration_v2_legacy_imports`;
        assert.equal(pending[0]?.transcript_imported_at, null);
        yield* legacy.ensureTranscript(threadId);
        const transcript = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(
          transcript.messages.map((message) => message.text),
          ["Text 0", "Text 1", "Text 2", "Text 3", "Text 4", "Text 5"],
        );
        const imported =
          yield* sql`SELECT imported_message_count, transcript_imported_at FROM orchestration_v2_legacy_imports`;
        assert.equal(imported[0]?.imported_message_count, 6);
        assert.isNotNull(imported[0]?.transcript_imported_at);
        yield* sql`UPDATE projection_projects SET title = 'Keep V2 work'`;
      }).pipe(Effect.provide(layerImporter));
      assert.deepEqual(NodeFS.readFileSync(sourcePath), original);
      const v1 = new NodeSqlite.DatabaseSync(sourcePath);
      try {
        assert.equal(
          v1.prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations").get()?.id,
          52,
        );
        assert.equal(
          v1
            .prepare(
              "SELECT count(*) AS count FROM sqlite_master WHERE name = 'orchestration_v2_legacy_imports'",
            )
            .get()?.count,
          0,
        );
        v1.exec("UPDATE projection_threads SET title = 'Continued in V1'");
      } finally {
        v1.close();
      }
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.equal((yield* sql`SELECT title FROM projection_projects`)[0]?.title, "Keep V2 work");
        assert.equal((yield* sql`SELECT title FROM projection_threads`)[0]?.title, "V1 thread");
      }).pipe(Effect.provide(layerDatabase));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(directory, directory).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
      ),
    );
  },
);

const verified = () => Effect.void;

/** The caller's private directory for the import, inside the test's own, which it removes. */
const workDirectory = (directory: string) => NodeFS.mkdtempSync(NodePath.join(directory, ".work-"));

/** The guard's part of an import: a byte copy of the V1 main file and WAL. */
const copyOf = (sourcePath: string) => ({
  path: sourcePath,
  copyInto: (destination: string) =>
    Effect.sync(() => {
      NodeFS.copyFileSync(sourcePath, destination);
      if (NodeFS.existsSync(`${sourcePath}-wal`)) {
        NodeFS.copyFileSync(`${sourcePath}-wal`, `${destination}-wal`);
      }
    }),
});

it.effect("includes committed WAL data and does not publish a failed snapshot", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-snapshot-"));
  const sourcePath = NodePath.join(directory, "state.sqlite");
  const destinationPath = NodePath.join(directory, "statev2.sqlite");
  return Effect.gen(function* () {
    NodeFS.writeFileSync(sourcePath, "invalid SQLite");
    const failure = yield* Effect.flip(
      importLegacyDatabase(destinationPath, copyOf(sourcePath), verified, workDirectory(directory)),
    );
    assert.isFalse(Predicate.isTagged(failure.cause, "V2DatabaseImportError"));
    assert.isFalse(NodeFS.existsSync(destinationPath));
    NodeFS.unlinkSync(sourcePath);
    const source = new NodeSqlite.DatabaseSync(sourcePath);
    try {
      source.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE messages(text TEXT); INSERT INTO messages VALUES ('committed'); CREATE TABLE dropped(blob BLOB); INSERT INTO dropped VALUES (randomblob(65536)); DROP TABLE dropped; BEGIN; INSERT INTO messages VALUES ('uncommitted');",
      );
      yield* importLegacyDatabase(
        destinationPath,
        copyOf(sourcePath),
        verified,
        workDirectory(directory),
      );
      const copy = new NodeSqlite.DatabaseSync(destinationPath, { readOnly: true });
      try {
        assert.deepEqual(
          copy
            .prepare("SELECT text FROM messages")
            .all()
            .map((row) => row.text),
          ["committed"],
        );
        assert.deepEqual(copy.prepare("PRAGMA auto_vacuum").get(), { auto_vacuum: 2 });
        assert.deepEqual(copy.prepare("PRAGMA freelist_count").get(), { freelist_count: 0 });
      } finally {
        copy.close();
      }
      source.exec("ROLLBACK");
    } finally {
      source.close();
    }
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

const resolved = (specifier: string) =>
  JSON.stringify(
    NodeURL.pathToFileURL(NodeModule.createRequire(import.meta.url).resolve(specifier)).href,
  );

/** Imports `argv[2]` into `argv[3]` through the work directory `argv[4]`. */
const importInChild = `
import * as NodeFS from "node:fs";
const NodeServices = await import(${resolved("@effect/platform-node/NodeServices")});
const Effect = await import(${resolved("effect/Effect")});
const { importLegacyDatabase } = await import(${JSON.stringify(new URL("./initializeV2Database.ts", import.meta.url).href)});
const [sourcePath, destinationPath, workDirectory] = process.argv.slice(2);
const copyInto = (destination) => Effect.sync(() => NodeFS.copyFileSync(sourcePath, destination));
await Effect.runPromise(
  importLegacyDatabase(destinationPath, { path: sourcePath, copyInto }, () => Effect.void, workDirectory).pipe(
    Effect.provide(NodeServices.layer),
  ),
);
`;

it.effect("keeps every temporary file of an import out of the OS temp directory", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-temp-"));
  const sourcePath = NodePath.join(directory, "state.sqlite");
  const destinationPath = NodePath.join(directory, "statev2.sqlite");
  // SQLite reads its temp directory once per process, so the import runs in a child whose temp
  // directory is this test's own: other tests' temp files cannot appear in it.
  const temp = NodePath.join(directory, "os-temp");
  NodeFS.mkdirSync(temp);
  return Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 52 }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: sourcePath })),
    );
    // 8 MiB, past SQLite's page cache, so VACUUM's working copy spills to a file unless kept in memory.
    const source = new NodeSqlite.DatabaseSync(sourcePath);
    source.exec(
      "CREATE TABLE bulk (payload BLOB); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4096) INSERT INTO bulk SELECT randomblob(2048) FROM n;",
    );
    source.close();
    const seen = new Set<string>();
    const waiters = new Set<() => void>();
    const watcher = NodeFS.watch(temp, (_event, name) => {
      if (name !== null) seen.add(name);
      for (const waiter of waiters) waiter();
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => watcher.close()));

    // A file, as `-e` with `--input-type=module` would make the snapshot worker an ES module too.
    const script = NodePath.join(directory, "import.mjs");
    NodeFS.writeFileSync(script, importInChild);
    NodeChildProcess.execFileSync(
      process.execPath,
      ["--no-warnings", script, sourcePath, destinationPath, workDirectory(directory)],
      {
        cwd: import.meta.dirname,
        env: { ...process.env, TMPDIR: temp, SQLITE_TMPDIR: temp, TEMP: temp, TMP: temp },
        stdio: "pipe",
      },
    );
    // Events arrive in order: once the watcher reports this file, it has reported the import's.
    yield* Effect.callback<void>((resume) => {
      const reported = () => {
        if (seen.has("control")) resume(Effect.void);
      };
      waiters.add(reported);
      NodeFS.writeFileSync(NodePath.join(temp, "control"), "");
      reported();
      return Effect.sync(() => waiters.delete(reported));
    });

    assert.isTrue(NodeFS.existsSync(destinationPath));
    assert.deepEqual(
      [...seen].filter((name) => name !== "control"),
      [],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

/** A V1 store past SQLite's page cache, so VACUUM's working copy spills to a temp file. */
const largeV1 = (sourcePath: string, mebibytes: number) =>
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 52 }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: sourcePath })),
    );
    const source = new NodeSqlite.DatabaseSync(sourcePath);
    source.exec(
      `CREATE TABLE bulk (payload BLOB); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${mebibytes * 512}) INSERT INTO bulk SELECT randomblob(2048) FROM n;`,
    );
    source.close();
  });

/**
 * Every name the OS reports in `directory`, once the watcher is reporting, and a fence that waits
 * until it has reported all. Probe and fence names are left out of `seen`.
 */
const watchNames = (directory: string) =>
  Effect.gen(function* () {
    const seen = new Set<string>();
    const reported = new Set<string>();
    const listeners = new Set<(name: string) => void>();
    const isOwn = (name: string) =>
      name === "fence" || name.startsWith("ready-") || name === NodePath.basename(directory);
    const watcher = NodeFS.watch(directory, (_event, name) => {
      if (name === null) return;
      reported.add(name);
      if (!isOwn(name)) seen.add(name);
      for (const listener of listeners) listener(name);
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => watcher.close()));
    const reportedName = (name: string) =>
      Effect.callback<void>((resume) => {
        const check = () => {
          if (reported.has(name)) resume(Effect.void);
        };
        listeners.add(check);
        check();
        return Effect.sync(() => listeners.delete(check));
      });
    // FSEvents starts its stream after fs.watch returns and announces nothing, so probe until the
    // watcher reports one, as serveRefusal's observer does.
    let ready = false;
    for (let attempt = 0; attempt < 250 && !ready; attempt++) {
      const probe = NodePath.join(directory, `ready-${attempt}`);
      NodeFS.writeFileSync(probe, "");
      NodeFS.rmSync(probe);
      ready = Option.isSome(
        yield* reportedName(`ready-${attempt}`).pipe(Effect.timeoutOption("40 millis")),
      );
    }
    if (!ready) return yield* Effect.die(new Error("The watcher never started"));
    const fence = Effect.suspend(() => {
      NodeFS.writeFileSync(NodePath.join(directory, "fence"), "");
      return reportedName("fence");
    });
    return { seen, listeners, fence };
  });

it.live("spills VACUUM's working copy only into the import's work directory", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-spill-"));
  const sourcePath = NodePath.join(directory, "state.sqlite");
  const destinationPath = NodePath.join(directory, "statev2.sqlite");
  return Effect.gen(function* () {
    yield* largeV1(sourcePath, 8);
    const work = workDirectory(directory);
    const { seen, fence } = yield* watchNames(work);
    yield* importLegacyDatabase(destinationPath, copyOf(sourcePath), verified, work);
    yield* fence;
    const names = [...seen];
    assert.isTrue(names.some((name) => /^etilqs_[0-9a-f]+$/.test(name)));
    assert.deepEqual(
      names.filter(
        (name) =>
          !/^etilqs_[0-9a-f]+$/.test(name) &&
          name !== "source.sqlite" &&
          name !== "snapshot.sqlite",
      ),
      [],
    );
    assert.deepEqual(NodeFS.readdirSync(work), ["fence"]);
  }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "stops the snapshot process when interrupted mid-VACUUM",
  () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-killed-"));
    const sourcePath = NodePath.join(directory, "state.sqlite");
    const destinationPath = NodePath.join(directory, "statev2.sqlite");
    return Effect.gen(function* () {
      yield* largeV1(sourcePath, 64);
      const work = workDirectory(directory);
      const { listeners } = yield* watchNames(work);
      let child: NodeChildProcess.ChildProcess | undefined;
      const exited = yield* Deferred.make<string>();
      const spilling = yield* Deferred.make<void>();
      // Signals go only through the live handle, which Node stops using once the child is reaped.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }),
      );
      // Frozen the moment VACUUM spills, so the interruption lands while it runs.
      listeners.add((name) => {
        if (!/^etilqs_/.test(name) || child === undefined) return;
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGSTOP");
        Deferred.doneUnsafe(spilling, Exit.void);
      });
      const running = yield* importLegacyDatabase(
        destinationPath,
        copyOf(sourcePath),
        verified,
        work,
      ).pipe(
        Effect.provideService(SnapshotProcessStarted, (started) => {
          child = started;
          started.once("exit", (code, signal) =>
            Deferred.doneUnsafe(exited, Exit.succeed(String(signal ?? code))),
          );
        }),
        Effect.forkChild,
      );
      // An import or a child that ends before the spill fails the test with its cause, instead of
      // leaving it waiting; an import that fails before its spawn never starts a child.
      yield* Effect.raceAllFirst([
        Deferred.await(spilling),
        Deferred.await(exited).pipe(
          Effect.flatMap((how) =>
            Effect.die(new Error(`The child exited (${how}) before it spilled`)),
          ),
        ),
        Fiber.await(running).pipe(
          Effect.flatMap((exit) =>
            Effect.die(
              new Error(
                `The import ended before the child spilled: ${Exit.isSuccess(exit) ? "it succeeded" : Cause.pretty(exit.cause)}`,
              ),
            ),
          ),
        ),
      ]);
      yield* Fiber.interrupt(running);

      // The import waits for the child to close, so a child it did not kill is still running here.
      assert.equal(child?.signalCode, "SIGKILL");
      assert.isFalse(NodeFS.existsSync(NodePath.join(work, "snapshot.sqlite")));
      assert.isFalse(NodeFS.existsSync(destinationPath));
      assert.deepEqual(
        NodeFS.readdirSync(work).filter((name) => /^etilqs_/.test(name)),
        [],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.ensuring(
        Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
      ),
    );
  },
);

it.effect("keeps the snapshot process's memory well under the size of the store", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-memory-"));
  const sourcePath = NodePath.join(directory, "state.sqlite");
  return Effect.gen(function* () {
    // Over 128 MiB of rows, more than 64 times SQLite's default 2 MiB page cache.
    yield* largeV1(sourcePath, 128);
    const size = NodeFS.statSync(sourcePath).size;
    const peakKiB = (source: string) =>
      Number(
        NodeChildProcess.execFileSync(
          process.execPath,
          ["-e", `${source}\nconsole.log(process.resourceUsage().maxRSS);`, sourcePath],
          {
            encoding: "utf8",
            env: { ...process.env, SQLITE_TMPDIR: directory, TMPDIR: directory },
          },
        ).trim(),
      );
    const baseline = peakKiB(`require("node:sqlite");`);
    const vacuum = peakKiB(snapshotVacuumSource);
    const source = new NodeSqlite.DatabaseSync(sourcePath, { readOnly: true });
    assert.deepEqual(source.prepare("PRAGMA auto_vacuum").get(), { auto_vacuum: 2 });
    source.close();
    assert.isBelow((vacuum - baseline) * 1024, size / 8);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

it.effect("gives the snapshot process its temp directory under every case of each name", () =>
  Effect.sync(() => {
    const environment = snapshotProcessEnvironment(
      {
        PATH: "/bin",
        tmpdir: "/tmp/a",
        Temp: "/tmp/b",
        tmp: "/tmp/c",
        sqlite_tmpdir: "/tmp/d",
        NODE_OPTIONS: "--input-type=module",
        node_options: "--inspect",
        WATCH_REPORT_DEPENDENCIES: "1",
      },
      "/work",
    );
    assert.deepEqual(environment, {
      PATH: "/bin",
      ELECTRON_RUN_AS_NODE: "1",
      SQLITE_TMPDIR: "/work",
      TMPDIR: "/work",
      TMP: "/work",
      TEMP: "/work",
    });
  }),
);

it.effect("imports V1 when the server's NODE_OPTIONS would make `-e` an ES module", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-node-options-"));
  const sourcePath = NodePath.join(directory, "state.sqlite");
  const destinationPath = NodePath.join(directory, "statev2.sqlite");
  return Effect.gen(function* () {
    yield* largeV1(sourcePath, 1);
    yield* importLegacyDatabase(
      destinationPath,
      copyOf(sourcePath),
      verified,
      workDirectory(directory),
    ).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        NODE_OPTIONS: "--input-type=module",
      }),
    );
    assert.isTrue(NodeFS.existsSync(destinationPath));
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

it.effect.each([
  ["a path with a NUL byte, which spawn rejects at once", "bad\0path"],
  ["a missing executable, as spawn reports later", "/nonexistent/t3-snapshot-process"],
])("fails the import, publishing nothing, for %s", ([, executable]) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-spawn-"));
  const sourcePath = NodePath.join(directory, "state.sqlite");
  const destinationPath = NodePath.join(directory, "statev2.sqlite");
  return Effect.gen(function* () {
    yield* largeV1(sourcePath, 1);
    const error = yield* importLegacyDatabase(
      destinationPath,
      copyOf(sourcePath),
      verified,
      workDirectory(directory),
    ).pipe(Effect.provideService(HostProcess.ExecutablePath, executable), Effect.flip);
    assert.instanceOf(error, V2DatabaseImportError);
    assert.isFalse(NodeFS.existsSync(destinationPath));
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "runs VACUUM through bin.ts's hidden subcommand in a single executable",
  () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-sea-"));
    const sourcePath = NodePath.join(directory, "state.sqlite");
    const destinationPath = NodePath.join(directory, "statev2.sqlite");
    // Stands in for the t3 executable, which runs bin.ts for any arguments and ignores `-e`.
    const executable = NodePath.join(directory, "t3");
    NodeFS.writeFileSync(
      executable,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(NodePath.resolve(import.meta.dirname, "../bin.ts"))} "$@"\n`,
      { mode: 0o700 },
    );
    return Effect.gen(function* () {
      yield* largeV1(sourcePath, 1);
      yield* importLegacyDatabase(
        destinationPath,
        copyOf(sourcePath),
        verified,
        workDirectory(directory),
      ).pipe(
        Effect.provideService(HostProcess.IsExecutable, true),
        Effect.provideService(HostProcess.ExecutablePath, executable),
      );
      const published = new NodeSqlite.DatabaseSync(destinationPath, { readOnly: true });
      assert.deepEqual(published.prepare("PRAGMA auto_vacuum").get(), { auto_vacuum: 2 });
      published.close();
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.ensuring(
        Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
      ),
    );
  },
);

it.effect("marks only a SQLite file rollback-mode", () =>
  Effect.sync(() => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-header-"));
    try {
      const other = NodePath.join(directory, "other.sqlite");
      const bytes = new Uint8Array(100).fill(2);
      NodeFS.writeFileSync(other, bytes);
      leaveWalMode(other);
      assert.deepEqual(new Uint8Array(NodeFS.readFileSync(other)), bytes);

      const store = NodePath.join(directory, "store.sqlite");
      const database = new NodeSqlite.DatabaseSync(store);
      database.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x)");
      database.close();
      leaveWalMode(store);
      assert.deepEqual([...NodeFS.readFileSync(store).subarray(18, 20)], [1, 1]);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }),
);

it.effect("starts fresh without V1 and never imports over existing V2 state", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-fresh-"));
  const destinationPath = NodePath.join(directory, "userdata", "statev2.sqlite");
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const layerDatabase = SqlitePersistence.layerCliConfig.pipe(
      Layer.provide(ServerConfig.layer({ ...config, dbPath: destinationPath })),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES ('fresh', 'fresh V2 work', '/tmp/fresh', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
    }).pipe(Effect.provide(layerDatabase));
    const sourcePath = NodePath.join(NodePath.dirname(destinationPath), "state.sqlite");
    assert.isFalse(NodeFS.existsSync(sourcePath));
    NodeFS.writeFileSync(sourcePath, "This source must never be opened once V2 exists");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.equal((yield* sql`SELECT title FROM projection_projects`)[0]?.title, "fresh V2 work");
    }).pipe(Effect.provide(layerDatabase));
    const failure = yield* Effect.flip(
      importLegacyDatabase(destinationPath, copyOf(sourcePath), verified, workDirectory(directory)),
    );
    assert.instanceOf(failure, V2DatabaseImportError);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(directory, directory).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

it.effect("publishes nothing when the imported copy fails verification", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-unverified-"));
  const sourcePath = NodePath.join(directory, "state.sqlite");
  const destinationPath = NodePath.join(directory, "statev2.sqlite");
  return Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 52 }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: sourcePath })),
    );
    const original = NodeFS.readFileSync(sourcePath);
    const failure = yield* Effect.flip(
      importLegacyDatabase(
        destinationPath,
        copyOf(sourcePath),
        () => Effect.fail("not exact" as const),
        workDirectory(directory),
      ),
    );
    assert.equal(failure, "not exact");
    assert.deepEqual(
      NodeFS.readdirSync(directory).filter((entry) => !entry.startsWith(".work-")),
      ["state.sqlite"],
    );
    assert.deepEqual(NodeFS.readFileSync(sourcePath), original);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

it.effect("leaves every import-named directory it did not record, even a dead one", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-unrecorded-"));
  const killed = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
  const others = [
    ".v2-import-ABC123",
    ".v2-import-ABC1234",
    `.v2-import-${killed}-Wm3nPa`,
    `.v2-import-${process.pid}-Kq81Zx`,
  ];
  return Effect.gen(function* () {
    for (const name of others) {
      NodeFS.mkdirSync(NodePath.join(directory, name));
      NodeFS.writeFileSync(NodePath.join(directory, name, "keep"), "someone else's");
    }
    const destinationPath = NodePath.join(directory, "statev2.sqlite");
    const sourcePath = NodePath.join(directory, "state.sqlite");
    const source = new NodeSqlite.DatabaseSync(sourcePath);
    source.exec("CREATE TABLE v1 (id INTEGER)");
    source.close();
    yield* importLegacyDatabase(
      destinationPath,
      copyOf(sourcePath),
      verified,
      workDirectory(directory),
    );
    for (const name of others) {
      assert.equal(
        NodeFS.readFileSync(NodePath.join(directory, name, "keep"), "utf8"),
        "someone else's",
      );
    }
    assert.equal(NodeFS.statSync(destinationPath).nlink, 1);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

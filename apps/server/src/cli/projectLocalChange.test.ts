// @effect-diagnostics nodeBuiltinImport:off - CLI integration uses temporary Node paths.
// @effect-diagnostics globalFetch:off - The stub server hands over to a real refused connection.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { Command } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { cli } from "../binCli.ts";
import { BUILD_MIGRATION_HEAD } from "../persistence/databaseMigrationHead.ts";
import { PINNED_SCHEMA_DIGEST } from "../persistence/SchemaManifestPreflight.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { persistServerRuntimeState } from "../serverRuntimeState.ts";

// Counts every guard a CLI command runs on the store, wherever the command opens it.
const guards = vi.hoisted(() => ({ runs: 0 }));
vi.mock("../persistence/DatabaseGuard.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../persistence/DatabaseGuard.ts")>();
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const counted = Effect.sync(() => {
    guards.runs += 1;
  });
  return {
    ...actual,
    guardDatabase: (...args: Parameters<typeof actual.guardDatabase>) =>
      Effect.andThen(counted, actual.guardDatabase(...args)),
    layerCurrentOwnership: Layer.unwrap(Effect.as(counted, actual.layerCurrentOwnership)),
  };
});

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);
const runCli = (args: ReadonlyArray<string>) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(Effect.provide(layerCliRuntime));

const projectRows = (dbPath: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return JSON.stringify(db.prepare("SELECT * FROM projection_projects").all());
  } finally {
    db.close();
  }
};

/** A started server: it holds the lock, records the store it checked and publishes its port. */
const startFakeServer = Effect.fn("test.startFakeServer")(function* (baseDir: string) {
  const statePath = NodePath.join(baseDir, "userdata", "server-runtime.json");
  const dbPath = NodeFS.realpathSync(NodePath.join(baseDir, "userdata", "statev2.sqlite"));
  const port = yield* (yield* NetService.NetService).reserveLoopbackPort("127.0.0.1");
  const state = {
    version: 1,
    pid: process.pid,
    port,
    origin: `http://127.0.0.1:${port}`,
    startedAt: "2026-06-20T00:00:00.000Z",
  } as const;
  yield* persistServerRuntimeState({ path: statePath, state: { ...state, ownerId: "test-owner" } });
  const scope = yield* Scope.make();
  const ownership = yield* ServerOwnership.acquireServerOwnership(statePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Scope.provide(scope),
  );
  const { dev, ino } = NodeFS.statSync(dbPath, { bigint: true });
  yield* ownership.recordValidatedDatabase({
    path: dbPath,
    dev: String(dev),
    ino: String(ino),
    manifestDigest: PINNED_SCHEMA_DIGEST,
    migrationHead: BUILD_MIGRATION_HEAD,
  });
  yield* ownership.publish(state);
  return { dbPath, scope };
});

/** A store with one project, and a second folder to add; the guard count starts after it. */
const setup = Effect.fn("test.setup")(function* () {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-project-local-change-"));
  const baseDir = NodePath.join(root, "state");
  const first = NodePath.join(root, "first");
  const second = NodePath.join(root, "second");
  NodeFS.mkdirSync(first);
  NodeFS.mkdirSync(second);
  yield* runCli(["project", "add", first, "--base-dir", baseDir]);
  guards.runs = 0;
  return { baseDir, second, dbPath: NodePath.join(baseDir, "userdata", "statev2.sqlite") };
});

// regression: a second guard ran while the command's own connection could still checkpoint.
it.effect("a local project change opens and checks the store once", () =>
  Effect.gen(function* () {
    const { baseDir, second, dbPath } = yield* setup();

    yield* runCli(["project", "add", second, "--base-dir", baseDir]);

    assert.strictEqual(guards.runs, 1);
    assert.include(projectRows(dbPath), second);
  }).pipe(Effect.provide(layerCliRuntime)),
);

it.effect.each([
  { label: "changes the store once the guard passes", alias: false },
  { label: "refuses when the newly owned store fails the guard", alias: true },
])("a server present at open but gone before the change: $label", ({ alias }) =>
  Effect.gen(function* () {
    const { baseDir, second } = yield* setup();
    const server = yield* startFakeServer(baseDir);
    const requested = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    // The server stops between the CLI's open and its change, so its connection is refused.
    const fetch: typeof globalThis.fetch = async (input, init) => {
      requested.resolve();
      await stopped.promise;
      return globalThis.fetch(input, init);
    };
    const running = yield* runCli(["project", "add", second, "--base-dir", baseDir]).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.exit,
      Effect.forkChild,
    );
    yield* Effect.promise(() => requested.promise);
    yield* Scope.close(server.scope, Exit.void);
    // A second name fails the guard, so only a guarded open can refuse here.
    if (alias) NodeFS.linkSync(server.dbPath, `${server.dbPath}.alias`);
    stopped.resolve();
    const exit = yield* Fiber.join(running);
    if (alias) NodeFS.rmSync(`${server.dbPath}.alias`);

    // The open under the server's lock was unguarded, so the change taking ownership guards it.
    assert.strictEqual(guards.runs, 1);
    if (alias) {
      assert.include(
        Cause.pretty(Exit.isFailure(exit) ? exit.cause : Cause.empty),
        "Refused (aliased)",
      );
      assert.notInclude(projectRows(server.dbPath), second);
    } else {
      assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
      assert.include(projectRows(server.dbPath), second);
    }
  }).pipe(Effect.provide(layerCliRuntime)),
);

it.effect.each([
  { label: "stops replying mid-request", server: "hangs", outcome: "RunningServerNoReplyError" },
  { label: "answers with an error", server: "fails", outcome: "HttpClientError" },
] as const)(
  "a project change the running server may have received is not repeated locally when it $label",
  ({ server, outcome }) =>
    Effect.gen(function* () {
      const { baseDir, second } = yield* setup();
      const fake = yield* startFakeServer(baseDir);
      const started = Promise.withResolvers<void>();
      const fetch: typeof globalThis.fetch =
        server === "hangs"
          ? (_input, init) => {
              started.resolve();
              return new Promise((_resolve, reject) =>
                init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
              );
            }
          : async () => {
              started.resolve();
              return new Response(null, { status: 502 });
            };
      const running = yield* runCli(["project", "add", second, "--base-dir", baseDir]).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.exit,
        Effect.forkChild,
      );
      yield* Effect.promise(() => started.promise);
      if (server === "hangs") yield* TestClock.adjust("30 seconds");
      const exit = yield* Fiber.join(running);
      yield* Scope.close(fake.scope, Exit.void);

      assert.include(Cause.pretty(Exit.isFailure(exit) ? exit.cause : Cause.empty), outcome);
      assert.strictEqual(guards.runs, 0);
      assert.notInclude(projectRows(fake.dbPath), second);
    }).pipe(Effect.provide(layerCliRuntime)),
);

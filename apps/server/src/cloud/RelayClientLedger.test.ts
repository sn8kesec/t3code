// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as RelayClientLedger from "./RelayClientLedger.ts";

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const spawnSleep = Effect.acquireRelease(
  Effect.gen(function* () {
    const child = NodeChildProcess.spawn("sleep", ["600"], { stdio: "ignore" });
    const pid = child.pid;
    if (pid === undefined) return yield* Effect.die("spawn failed");
    const exited = yield* Deferred.make<void>();
    child.once("exit", () => Deferred.doneUnsafe(exited, Effect.void));
    return {
      pid,
      kill: Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(exited))),
    };
  }),
  ({ kill }) => kill,
);

const entryNames = (stateDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fs
      .readDirectory(path.join(stateDir, "relay-clients"))
      .pipe(Effect.orElseSucceed(() => []));
  });

const hostPlatform = HostProcess.Platform.defaultValue();
// procps accepts the same `ps` flags as macOS, so Linux also covers the macOS path.
const observedPlatforms: ReadonlyArray<NodeJS.Platform> =
  hostPlatform === "linux" ? ["linux", "darwin"] : hostPlatform === "darwin" ? ["darwin"] : [];

describe.each(observedPlatforms)("RelayClientLedger observing as %s", (platform) => {
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provide(NodeServices.layer),
    );

  it.live("stops a client left by a dead server and keeps one whose server still runs", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-ledger-" });
        const deadOwner = yield* spawnSleep;
        const liveOwner = yield* spawnSleep;
        const orphan = yield* spawnSleep;
        const adopted = yield* spawnSleep;

        const dead = yield* RelayClientLedger.make({ stateDir, ownerPid: deadOwner.pid });
        yield* Effect.asVoid(dead.track(orphan.pid));
        const live = yield* RelayClientLedger.make({ stateDir, ownerPid: liveOwner.pid });
        yield* Effect.asVoid(live.track(adopted.pid));
        yield* deadOwner.kill;

        const restarted = yield* RelayClientLedger.make({ stateDir });
        yield* restarted.reapOrphans;

        expect(isAlive(orphan.pid)).toBe(false);
        expect(isAlive(adopted.pid)).toBe(true);
        expect(yield* entryNames(stateDir)).toEqual([`${adopted.pid}.json`]);
      }),
    ),
  );

  it.live("never signals a recycled pid and forgets the stale record", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-ledger-" });
        const deadOwner = yield* spawnSleep;
        const unrelated = yield* spawnSleep;

        const dead = yield* RelayClientLedger.make({ stateDir, ownerPid: deadOwner.pid });
        yield* Effect.asVoid(dead.track(unrelated.pid));
        yield* deadOwner.kill;
        // The recorded client has exited and its pid now belongs to another process.
        const entryPath = path.join(stateDir, "relay-clients", `${unrelated.pid}.json`);
        const entry = JSON.parse(yield* fs.readFileString(entryPath));
        entry.client.startTime = "0";
        yield* fs.writeFileString(entryPath, JSON.stringify(entry));

        const restarted = yield* RelayClientLedger.make({ stateDir });
        yield* restarted.reapOrphans;

        expect(isAlive(unrelated.pid)).toBe(true);
        expect(yield* entryNames(stateDir)).toEqual([]);
      }),
    ),
  );
});

const spawnError = (code: string, syscall = "spawn") =>
  Object.assign(new Error(`${syscall} ${code}`), { code, errno: -1, syscall });

describe("RelayClientLedger when ps cannot run on macOS", () => {
  // Every spawn of ps ends this way, so the ledger decides without seeing any process.
  const startWith = (spawn: ChildProcessSpawner.ChildProcessSpawner["Service"]["spawn"]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-ledger-" });
      const self = { pid: process.pid, startTime: "Mon Jan  1 00:00:00 2024" };
      const entryPath = path.join(stateDir, "relay-clients", `${process.pid}.json`);
      yield* fs.makeDirectory(path.dirname(entryPath), { recursive: true });
      yield* fs.writeFileString(
        entryPath,
        JSON.stringify({ version: 1, client: { ...self, command: "relay" }, owner: self }),
      );
      const started = yield* Effect.exit(
        RelayClientLedger.make({ stateDir }).pipe(
          Effect.flatMap((ledger) => ledger.reapOrphans),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(spawn),
          ),
        ),
      );
      return { started, entries: yield* entryNames(stateDir) };
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provide(NodeServices.layer),
    );

  it.effect.each([
    {
      label: "a sandbox refuses the spawn",
      // Node throws EPERM synchronously, and the Node spawner raises the throw as a defect.
      spawn: () =>
        Effect.sync(() => {
          throw spawnError("EPERM");
        }),
    },
    {
      label: "a sandbox refuses the spawn of /bin/ps by name",
      spawn: () =>
        Effect.sync(() => {
          throw spawnError("EPERM", "spawn /bin/ps");
        }),
    },
    {
      label: "ps fails to start",
      spawn: () =>
        Effect.fail(
          PlatformError.systemError({ _tag: "NotFound", module: "ChildProcess", method: "spawn" }),
        ),
    },
  ])("starts and keeps every record when $label", ({ spawn }) =>
    Effect.gen(function* () {
      const { started, entries } = yield* startWith(spawn);

      assert.isTrue(
        Exit.isSuccess(started),
        Exit.isFailure(started) ? Cause.pretty(started.cause) : "",
      );
      // Nothing about the recorded processes is known, so nothing is stopped or forgotten.
      assert.deepStrictEqual(entries, [`${process.pid}.json`]);
    }),
  );

  it.effect.each([
    { label: "another spawn errno", defect: spawnError("E2BIG") },
    { label: "EPERM from another call", defect: spawnError("EPERM", "spawnSync /bin/ps") },
    { label: "a bug", defect: new TypeError("not a spawn refusal") },
  ])("still fails startup on $label", ({ defect }) =>
    Effect.gen(function* () {
      const { started } = yield* startWith(() => Effect.die(defect));

      assert.isTrue(Exit.isFailure(started));
      assert.strictEqual(Exit.isFailure(started) ? Cause.squash(started.cause) : undefined, defect);
    }),
  );
});

// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

const SERVE_ARGS = ["serve", "--hostname=127.0.0.1", "--port=4096"];

// A sandbox or another user's process can refuse the stop signals; the ledger must notice.
const signals = vi.hoisted(() => ({ denied: false }));
vi.mock("@t3tools/provider-core/server/processGroup", async () => {
  const actual = await import("@t3tools/provider-core/server/processGroup");
  return {
    ...actual,
    signalProcessGroup: (pid: number, signal: NodeJS.Signals | 0) => {
      if (signals.denied && signal !== 0) {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM", syscall: "kill" });
      }
      actual.signalProcessGroup(pid, signal);
    },
  };
});

const groupExists = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

// A group of zombies can be reaped between a check and the kill, so ESRCH just means it is gone.
const killGroup = (pgid: number) =>
  Effect.sync(() => {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch (cause) {
      if (!(cause instanceof Error && "code" in cause && cause.code === "ESRCH")) throw cause;
    }
  });

// libuv ignores a failed setsid(), which happens when the new pid equals the id of a group
// that still has members (such as a sleep orphaned by an earlier test). The child would then
// share the test worker's group, so the script first confirms it leads its own group and exits
// with 97 before starting anything if it does not.
const groupLeaderGuard = `pgid="$(ps -o pgid= -p $$ 2>&1 | tr -d ' ')"; [ "$pgid" = "$$" ] || { echo "ungrouped:$pgid"; exit 97; }; echo grouped; `;

// Yields the group, or a description of why this shell cannot be used as one.
const spawnGroupLeader = (args: ReadonlyArray<string>, script: string) =>
  Effect.gen(function* () {
    const child = NodeChildProcess.spawn("/bin/sh", ["-c", groupLeaderGuard + script, ...args], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const pid = child.pid;
    if (pid === undefined) return yield* Effect.die("spawn failed");
    const grouped = yield* Deferred.make<true | string>();
    const exited = yield* Deferred.make<NodeJS.Signals | null>();
    child.once("exit", (_code, signal) => Deferred.doneUnsafe(exited, Effect.succeed(signal)));
    // "close" fires after stdout drains, so a guard line always lands first. It only fires before
    // "grouped" when the shell died without starting the script, such as from a signal.
    child.once("close", (code, signal) =>
      Deferred.doneUnsafe(
        grouped,
        Effect.succeed(
          `shell ${pid} exited (code ${code}, signal ${signal}) before its group check`,
        ),
      ),
    );
    NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
      if (line === "grouped") Deferred.doneUnsafe(grouped, Effect.succeed(true));
      if (line.startsWith("ungrouped:")) {
        const output = line.slice("ungrouped:".length);
        Deferred.doneUnsafe(
          grouped,
          Effect.succeed(`\`ps -o pgid= -p ${pid}\` printed ${JSON.stringify(output)}`),
        );
      }
    });
    const result = yield* Deferred.await(grouped);
    return result === true ? { pid, exited: Deferred.await(exited) } : result;
  });

// A pid colliding with a live group id is rare, so a few retries clear it. Repeated failures
// mean the guard itself is broken (for example a missing or BusyBox `ps`).
const GROUP_LEADER_ATTEMPTS = 5;

const spawnGroup = (args: ReadonlyArray<string>, script = "sleep 600 & wait") =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      let failure = "";
      for (let attempt = 0; attempt < GROUP_LEADER_ATTEMPTS; attempt++) {
        const group = yield* spawnGroupLeader(args, script);
        if (typeof group !== "string") return group;
        failure = group;
      }
      return yield* Effect.die(
        `no shell led its own process group after ${GROUP_LEADER_ATTEMPTS} attempts; last: ${failure}`,
      );
    }),
    ({ pid }) => killGroup(pid),
  );

const recordFromDeadServer = (stateDir: string, server: { readonly pid: number }) =>
  Effect.gen(function* () {
    const previousServer = yield* spawnGroup([]);
    const previousLedger = yield* OpenCodeServerLedger.make({
      stateDir,
      ownerPid: previousServer.pid,
    });
    yield* Effect.asVoid(previousLedger.track({ pid: server.pid, port: 4096, args: SERVE_ARGS }));
    yield* killGroup(previousServer.pid);
    yield* previousServer.exited;
  });

const hostPlatform = HostProcess.Platform.defaultValue();
// procps accepts the same `ps` flags as macOS, so Linux also covers the macOS path.
const observedPlatforms: ReadonlyArray<NodeJS.Platform> =
  hostPlatform === "linux" ? ["linux", "darwin"] : hostPlatform === "darwin" ? ["darwin"] : [];

describe.each(observedPlatforms)("OpenCodeServerLedger observing as %s", (platform) => {
  const provideHost = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provide(NodeServices.layer),
    );

  it.live("stops an OpenCode server group left by a server that died", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
      const orphan = yield* spawnGroup(SERVE_ARGS);
      yield* recordFromDeadServer(stateDir, orphan);
      expect(yield* fs.readDirectory(path.join(stateDir, "opencode-servers"))).toHaveLength(1);

      const restarted = yield* OpenCodeServerLedger.make({ stateDir });
      yield* restarted.reapOrphans;

      expect(yield* orphan.exited).toBe("SIGTERM");
      expect(groupExists(orphan.pid)).toBe(false);
      expect(yield* fs.readDirectory(path.join(stateDir, "opencode-servers"))).toEqual([]);
    }).pipe(provideHost),
  );

  it.live("records a group whose spawned wrapper already exited", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
      const gate = path.join(stateDir, "gate");
      const ready = path.join(stateDir, "ready");
      NodeChildProcess.execFileSync("mkfifo", [gate, ready]);
      // The wrapper's child is recorded before it execs and stopped after.
      const wrapper = yield* spawnGroup(
        SERVE_ARGS,
        `(read _ < '${gate}'; exec /bin/sh -c 'echo > "${ready}"; sleep 600 & wait' "$0" "$@") & exit 0`,
      );
      yield* wrapper.exited;
      expect(groupExists(wrapper.pid)).toBe(true);

      yield* recordFromDeadServer(stateDir, wrapper);
      expect(yield* fs.readDirectory(path.join(stateDir, "opencode-servers"))).toHaveLength(1);
      yield* fs.writeFileString(gate, "\n");
      yield* fs.readFileString(ready);

      const restarted = yield* OpenCodeServerLedger.make({ stateDir });
      yield* restarted.reapOrphans;

      expect(groupExists(wrapper.pid)).toBe(false);
      expect(yield* fs.readDirectory(path.join(stateDir, "opencode-servers"))).toEqual([]);
    }).pipe(provideHost),
  );

  it.live("stops a group recorded by an older server without serve arguments", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
      const orphan = yield* spawnGroup(SERVE_ARGS);
      yield* recordFromDeadServer(stateDir, orphan);
      const entryPath = path.join(stateDir, "opencode-servers", `${orphan.pid}.json`);
      const { args: _args, ...legacy } = JSON.parse(yield* fs.readFileString(entryPath));
      yield* fs.writeFileString(entryPath, JSON.stringify(legacy));

      const restarted = yield* OpenCodeServerLedger.make({ stateDir });
      yield* restarted.reapOrphans;

      expect(groupExists(orphan.pid)).toBe(false);
    }).pipe(provideHost),
  );

  it.live("stops a group whose wrapper appends its own options", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
      const orphan = yield* spawnGroup([...SERVE_ARGS, "--log-level=ERROR"]);
      yield* recordFromDeadServer(stateDir, orphan);

      const restarted = yield* OpenCodeServerLedger.make({ stateDir });
      yield* restarted.reapOrphans;

      expect(groupExists(orphan.pid)).toBe(false);
    }).pipe(provideHost),
  );

  it.live("leaves a recycled pid alone, and keeps its record while that group lives", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
      const unrelated = yield* spawnGroup(SERVE_ARGS);
      yield* recordFromDeadServer(stateDir, unrelated);
      const entryPath = path.join(stateDir, "opencode-servers", `${unrelated.pid}.json`);
      const entry = yield* fs.readFileString(entryPath);
      yield* fs.writeFileString(entryPath, entry.replace(/"startTime":"[^"]+"/, '"startTime":"1"'));

      const restarted = yield* OpenCodeServerLedger.make({ stateDir });
      yield* restarted.reapOrphans;

      expect(groupExists(unrelated.pid)).toBe(true);
      expect(yield* fs.exists(entryPath)).toBe(true);
    }).pipe(provideHost),
  );

  it.live("leaves a serve process on another port alone, and keeps its record while it lives", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
      const unrelated = yield* spawnGroup(SERVE_ARGS);
      yield* recordFromDeadServer(stateDir, unrelated);
      const entryPath = path.join(stateDir, "opencode-servers", `${unrelated.pid}.json`);
      const entry = yield* fs.readFileString(entryPath);
      yield* fs.writeFileString(entryPath, entry.replaceAll("--port=4096", "--port=4097"));

      const restarted = yield* OpenCodeServerLedger.make({ stateDir });
      yield* restarted.reapOrphans;

      expect(groupExists(unrelated.pid)).toBe(true);
      expect(yield* fs.exists(entryPath)).toBe(true);
    }).pipe(provideHost),
  );

  it.live(
    "keeps the record of a group that outlived its recorded leader, and signals nothing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
        const server = yield* spawnGroup(SERVE_ARGS);
        yield* recordFromDeadServer(stateDir, server);
        const entryPath = path.join(stateDir, "opencode-servers", `${server.pid}.json`);
        process.kill(server.pid, "SIGKILL");
        yield* server.exited;

        const restarted = yield* OpenCodeServerLedger.make({ stateDir });
        yield* restarted.reapOrphans;

        expect(groupExists(server.pid)).toBe(true);
        expect(yield* fs.exists(entryPath)).toBe(true);
      }).pipe(provideHost),
  );

  it.live("leaves the servers of a running T3 server alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
      const running = yield* OpenCodeServerLedger.make({ stateDir });
      const server = yield* spawnGroup(SERVE_ARGS);
      const forget = yield* running.track({ pid: server.pid, port: 4096, args: SERVE_ARGS });

      const other = yield* OpenCodeServerLedger.make({ stateDir });
      yield* other.reapOrphans;
      expect(groupExists(server.pid)).toBe(true);

      yield* forget;
      expect(yield* fs.readDirectory(path.join(stateDir, "opencode-servers"))).toEqual([]);
    }).pipe(provideHost),
  );
});

const spawnError = (code: string, syscall = "spawn") =>
  Object.assign(new Error(`${syscall} ${code}`), { code, errno: -1, syscall });

// A pid that no longer exists: a process that has already exited.
const exitedPid = Effect.callback<number>((resume) => {
  const child = NodeChildProcess.spawn("/usr/bin/true", [], { stdio: "ignore" });
  child.once("error", (cause) => resume(Effect.die(cause)));
  child.once("exit", () => resume(Effect.succeed(child.pid!)));
});

describe.skipIf(observedPlatforms.length === 0)(
  "OpenCodeServerLedger when ps cannot run on macOS",
  () => {
    const withSpawn =
      (spawn: ChildProcessSpawner.ChildProcessSpawner["Service"]["spawn"]) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(spawn),
          ),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );

    it.live.each([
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
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
            }),
          ),
      },
    ])("starts, signals nothing and keeps what it cannot see when $label", ({ spawn }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
        const directory = path.join(stateDir, "opencode-servers");
        yield* fs.makeDirectory(directory, { recursive: true });
        const record = (pgid: number, owner: number) =>
          fs.writeFileString(
            path.join(directory, `${pgid}.json`),
            JSON.stringify({
              version: 1,
              pgid,
              pid: pgid,
              startTime: "Mon Jan  1 00:00:00 2024",
              command: `/bin/sh -c sleep ${SERVE_ARGS.join(" ")}`,
              args: SERVE_ARGS,
              port: 4096,
              stateDir,
              owner: { pid: owner, startTime: "Mon Jan  1 00:00:00 2024" },
            }),
          );
        const liveOwner = yield* spawnGroup([]);
        const ofLiveOwner = yield* spawnGroup(SERVE_ARGS);
        const ofDeadOwner = yield* spawnGroup(SERVE_ARGS);
        const gone = yield* exitedPid;
        yield* record(ofLiveOwner.pid, liveOwner.pid);
        yield* record(ofDeadOwner.pid, yield* exitedPid);
        yield* record(gone, yield* exitedPid);

        const ledger = yield* OpenCodeServerLedger.make({ stateDir }).pipe(withSpawn(spawn));
        yield* ledger.reapOrphans;
        const untracked = yield* spawnGroup(SERVE_ARGS);
        yield* Effect.asVoid(ledger.track({ pid: untracked.pid, port: 4096, args: SERVE_ARGS }));

        // A live owner, or a member that still exists, may still be what was recorded.
        expect(groupExists(ofLiveOwner.pid)).toBe(true);
        expect(groupExists(ofDeadOwner.pid)).toBe(true);
        // Only a record whose owner and member are both gone is forgotten, and the server it
        // cannot see is not recorded under an owner it cannot prove.
        expect((yield* fs.readDirectory(directory)).toSorted()).toEqual(
          [`${ofLiveOwner.pid}.json`, `${ofDeadOwner.pid}.json`].toSorted(),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    const refusals = {
      "a typed PermissionDenied": () =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "ChildProcess",
            method: "spawn",
          }),
        ),
      "a synchronous spawn EPERM": () =>
        Effect.sync(() => {
          throw spawnError("EPERM");
        }),
    };
    const situations = [
      { owner: "alive", unobservable: ["owner"], reaped: false },
      { owner: "alive", unobservable: ["owner", "server"], reaped: false },
      { owner: "dead", unobservable: ["server"], reaped: false },
      { owner: "dead", unobservable: ["owner", "server"], reaped: false },
      // The recorded leader is gone, but the rest of its group may still be the server.
      { owner: "dead", unobservable: ["server"], reaped: false, leaderExited: true },
      // Controls: a visible owner keeps its record, and a vanished owner's pid proves it is gone.
      { owner: "alive", unobservable: ["server"], reaped: false },
      { owner: "dead", unobservable: ["owner"], reaped: true },
    ] as const;

    it.live.each(
      (Object.keys(refusals) as Array<keyof typeof refusals>).flatMap((refusal) =>
        situations.map((situation) => {
          const { owner, unobservable, reaped } = situation;
          const leaderExited = "leaderExited" in situation;
          const name = `${reaped ? "stops" : "keeps"} the group of a ${owner === "alive" ? "live" : "dead"} owner${leaderExited ? " without its leader" : ""} when ps for the ${unobservable.join(" and ")} fails with ${refusal}`;
          return [name, { owner, unobservable, reaped, refusal, leaderExited }] as const;
        }),
      ),
    )("%s", ([, { owner, unobservable, reaped, refusal, leaderExited }]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
        const directory = path.join(stateDir, "opencode-servers");
        const server = yield* spawnGroup(SERVE_ARGS);
        if (owner === "alive") {
          const previousServer = yield* spawnGroup([]);
          const previousLedger = yield* OpenCodeServerLedger.make({
            stateDir,
            ownerPid: previousServer.pid,
          });
          yield* Effect.asVoid(
            previousLedger.track({ pid: server.pid, port: 4096, args: SERVE_ARGS }),
          );
        } else {
          yield* recordFromDeadServer(stateDir, server);
        }
        const recorded = JSON.parse(
          yield* fs.readFileString(path.join(directory, `${server.pid}.json`)),
        ) as { readonly pid: number; readonly owner: { readonly pid: number } };
        if (leaderExited) {
          expect(recorded.pid).toBe(server.pid);
          process.kill(recorded.pid, "SIGKILL");
          yield* server.exited;
        }
        const hidden = new Set(
          unobservable.map((role) => String(role === "owner" ? recorded.owner.pid : recorded.pid)),
        );
        const real = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          command._tag === "StandardCommand" &&
          command.args.some((arg) => typeof arg === "string" && hidden.has(arg))
            ? refusals[refusal]()
            : real.spawn(command),
        );

        const ledger = yield* OpenCodeServerLedger.make({ stateDir }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* ledger.reapOrphans;

        expect(groupExists(server.pid)).toBe(!reaped);
        expect(yield* fs.readDirectory(directory)).toEqual(reaped ? [] : [`${server.pid}.json`]);
      }).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provide(NodeServices.layer),
      ),
    );

    it.effect("starts when ps never answers", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
        const making = yield* OpenCodeServerLedger.make({ stateDir }).pipe(
          withSpawn(() => Effect.never),
          Effect.forkChild,
        );
        yield* TestClock.adjust("5 seconds");
        const made = yield* Fiber.await(making);

        expect(Exit.isSuccess(made), Exit.isFailure(made) ? Cause.pretty(made.cause) : "").toBe(
          true,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect.each([
      { label: "another spawn errno", defect: spawnError("E2BIG") },
      { label: "EPERM from another call", defect: spawnError("EPERM", "spawnSync /bin/ps") },
      { label: "a bug", defect: new TypeError("not a spawn refusal") },
    ])("still fails startup on $label", ({ defect }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
        const made = yield* Effect.exit(
          OpenCodeServerLedger.make({ stateDir }).pipe(withSpawn(() => Effect.die(defect))),
        );

        expect(Exit.isFailure(made)).toBe(true);
        expect(Exit.isFailure(made) ? Cause.squash(made.cause) : undefined).toBe(defect);
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  },
);

const psHandle = (result: {
  readonly code: number;
  readonly stdout?: string;
  readonly stderr?: string;
}) => {
  const text = (value: string | undefined) =>
    value === undefined || value === ""
      ? Stream.empty
      : Stream.succeed(new TextEncoder().encode(value));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_201),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: text(result.stdout),
    stderr: text(result.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
};

// Records `server` as tracked by a live or a dead owner, using the real ps.
const recordServer = (
  stateDir: string,
  server: { readonly pid: number },
  owner: "alive" | "dead",
) =>
  Effect.gen(function* () {
    if (owner === "dead") return yield* recordFromDeadServer(stateDir, server);
    const previousServer = yield* spawnGroup([]);
    const previousLedger = yield* OpenCodeServerLedger.make({
      stateDir,
      ownerPid: previousServer.pid,
    });
    yield* Effect.asVoid(previousLedger.track({ pid: server.pid, port: 4096, args: SERVE_ARGS }));
  });

const readRecord = (stateDir: string, pgid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return JSON.parse(
      yield* fs.readFileString(path.join(stateDir, "opencode-servers", `${pgid}.json`)),
    ) as { readonly pid: number; readonly owner: { readonly pid: number } };
  });

describe.skipIf(observedPlatforms.length === 0)(
  "OpenCodeServerLedger reading ps output on macOS",
  () => {
    const OTHER_ROW = "    1     1 Ss   Mon Jan  1 00:00:00 2024     /sbin/launchd\n";
    const results = {
      "exit 1 with no output": { code: 1 },
      "exit 1 with a message on stderr": {
        code: 1,
        stderr: "ps: kvm_getprocs: Operation not permitted\n",
      },
      "exit 2 with no output": { code: 2 },
      "exit 143 (killed by SIGTERM)": { code: 143 },
      "exit 0 with an unparseable row": { code: 0, stdout: "PID PGID STAT STARTED COMMAND\n" },
      "exit 0 with no rows": { code: 0 },
      "exit 0 with rows for other processes only": { code: 0, stdout: OTHER_ROW },
    } as const;
    const cases = [
      // Exit 1 with nothing printed is how ps reports that no process matched.
      { owner: "alive", unreadable: "owner", result: "exit 1 with no output", reaped: true },
      {
        owner: "alive",
        unreadable: "owner",
        result: "exit 1 with a message on stderr",
        reaped: false,
      },
      { owner: "alive", unreadable: "owner", result: "exit 2 with no output", reaped: false },
      {
        owner: "alive",
        unreadable: "owner",
        result: "exit 143 (killed by SIGTERM)",
        reaped: false,
      },
      {
        owner: "alive",
        unreadable: "owner",
        result: "exit 0 with an unparseable row",
        reaped: false,
      },
      { owner: "alive", unreadable: "owner", result: "exit 0 with no rows", reaped: false },
      {
        owner: "alive",
        unreadable: "owner",
        result: "exit 0 with rows for other processes only",
        reaped: false,
      },
      { owner: "dead", unreadable: "server", result: "exit 2 with no output", reaped: false },
      {
        owner: "dead",
        unreadable: "server",
        result: "exit 0 with an unparseable row",
        reaped: false,
      },
      { owner: "dead", unreadable: "server", result: "exit 1 with no output", reaped: false },
    ] as const;

    it.live.each(
      cases.map(
        (row) =>
          [
            `${row.reaped ? "stops" : "keeps"} the group of a ${row.owner === "alive" ? "live" : "dead"} owner when ps for the ${row.unreadable} gives ${row.result}`,
            row,
          ] as const,
      ),
    )("%s", ([, { owner, unreadable, result, reaped }]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
        const server = yield* spawnGroup(SERVE_ARGS);
        yield* recordServer(stateDir, server, owner);
        const recorded = yield* readRecord(stateDir, server.pid);
        const target = String(unreadable === "owner" ? recorded.owner.pid : recorded.pid);
        const real = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          command._tag === "StandardCommand" && command.args.includes(target)
            ? Effect.succeed(psHandle(results[result]))
            : real.spawn(command),
        );

        const ledger = yield* OpenCodeServerLedger.make({ stateDir }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* ledger.reapOrphans;

        expect(groupExists(server.pid)).toBe(!reaped);
        expect(yield* fs.readDirectory(`${stateDir}/opencode-servers`)).toEqual(
          reaped ? [] : [`${server.pid}.json`],
        );
      }).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provide(NodeServices.layer),
      ),
    );
  },
);

describe.each(observedPlatforms)("OpenCodeServerLedger stopping as %s", (platform) => {
  it.live("keeps the record when stopping the group is denied", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
      const server = yield* spawnGroup(SERVE_ARGS);
      yield* recordFromDeadServer(stateDir, server);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          signals.denied = true;
        }),
        () =>
          Effect.sync(() => {
            signals.denied = false;
          }),
      );

      const restarted = yield* OpenCodeServerLedger.make({ stateDir });
      yield* restarted.reapOrphans;

      expect(groupExists(server.pid)).toBe(true);
      expect(yield* fs.readDirectory(`${stateDir}/opencode-servers`)).toEqual([
        `${server.pid}.json`,
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provide(NodeServices.layer),
    ),
  );
});

describe.skipIf(observedPlatforms.length === 0)(
  "OpenCodeServerLedger tracking without proof",
  () => {
    // Counts ps runs that look at the tracked group; the rest go to the real spawner.
    const countingPs = (pgid: number, refuse: boolean) =>
      Effect.gen(function* () {
        const real = yield* ChildProcessSpawner.ChildProcessSpawner;
        const runs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") return real.spawn(command);
          const args = command.args.filter((arg) => typeof arg === "string");
          if (!args.includes(String(pgid)) && !args.includes("-A")) return real.spawn(command);
          runs.push(args);
          return refuse && args.includes(String(pgid))
            ? Effect.succeed(psHandle({ code: 1, stderr: "ps: Operation not permitted\n" }))
            : real.spawn(command);
        });
        return { runs, spawner };
      });

    it.live("runs no ps when the owner is unproven", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
        const server = yield* spawnGroup(SERVE_ARGS);
        const { runs, spawner } = yield* countingPs(server.pid, false);
        const ledger = yield* OpenCodeServerLedger.make({
          stateDir,
          ownerPid: yield* exitedPid,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        yield* Effect.asVoid(ledger.track({ pid: server.pid, port: 4096, args: SERVE_ARGS }));

        expect(runs).toEqual([]);
        expect(yield* fs.exists(`${stateDir}/opencode-servers/${server.pid}.json`)).toBe(false);
      }).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provide(NodeServices.layer),
      ),
    );

    it.live("does not list every process when the leader cannot be read", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
        const server = yield* spawnGroup(SERVE_ARGS);
        const { runs, spawner } = yield* countingPs(server.pid, true);
        const ledger = yield* OpenCodeServerLedger.make({ stateDir }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        yield* Effect.asVoid(ledger.track({ pid: server.pid, port: 4096, args: SERVE_ARGS }));

        expect(runs.filter((args) => args.includes("-A"))).toEqual([]);
        expect(yield* fs.exists(`${stateDir}/opencode-servers/${server.pid}.json`)).toBe(false);
      }).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provide(NodeServices.layer),
      ),
    );
  },
);

describe.skipIf(observedPlatforms.length === 0)(
  "OpenCodeServerLedger reading /proc on Linux",
  () => {
    const START_TIME = "12345";
    const COMMAND = `opencode ${SERVE_ARGS.join(" ")}`;
    // Fields after the command name: state, ppid, pgrp, ..., starttime is the 20th.
    const stat = (pid: number) =>
      `${pid} (opencode) S 1 ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${START_TIME} 0 0`;

    it.live.each([
      [
        "stops the group when /proc has no entry for the owner",
        { owner: "NotFound", reaped: true },
      ],
      [
        "keeps the group when reading the owner's /proc entry is denied",
        { owner: "PermissionDenied", reaped: false },
      ],
    ] as const)("%s", ([, { owner: ownerRead, reaped }]) =>
      Effect.gen(function* () {
        const real = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* real.makeTempDirectoryScoped({ prefix: "t3-opencode-ledger-" });
        const directory = path.join(stateDir, "opencode-servers");
        const owner = yield* spawnGroup([]);
        const server = yield* spawnGroup(SERVE_ARGS);
        yield* real.makeDirectory(directory, { recursive: true });
        yield* real.writeFileString(
          path.join(directory, `${server.pid}.json`),
          JSON.stringify({
            version: 1,
            pgid: server.pid,
            pid: server.pid,
            startTime: START_TIME,
            command: COMMAND,
            args: SERVE_ARGS,
            port: 4096,
            stateDir,
            owner: { pid: owner.pid, startTime: START_TIME },
          }),
        );
        const procFs: FileSystem.FileSystem = {
          ...real,
          readFileString: (file, encoding) => {
            if (file === `/proc/${owner.pid}/stat`) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: ownerRead,
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: file,
                }),
              );
            }
            if (file === `/proc/${server.pid}/stat`) return Effect.succeed(stat(server.pid));
            if (file === `/proc/${server.pid}/cmdline`) {
              return Effect.succeed(`${COMMAND.replaceAll(" ", "\0")}\0`);
            }
            return real.readFileString(file, encoding);
          },
        };

        const ledger = yield* OpenCodeServerLedger.make({ stateDir }).pipe(
          Effect.provideService(FileSystem.FileSystem, procFs),
        );
        yield* ledger.reapOrphans;

        expect(groupExists(server.pid)).toBe(!reaped);
        expect(yield* real.readDirectory(directory)).toEqual(reaped ? [] : [`${server.pid}.json`]);
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(NodeServices.layer),
      ),
    );
  },
);

describe.skipIf(observedPlatforms.length === 0)("OpenCode server startup", () => {
  it.live("stops the group when interrupted while the server is being recorded", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-startup-" });
      const binaryPath = path.join(tempDir, "opencode");
      yield* fs.writeFileString(binaryPath, "#!/bin/sh\nsleep 600 &\nexit 0\n");
      yield* fs.chmod(binaryPath, 0o755);

      const spawned = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
      const recording = yield* Deferred.make<number>();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const layerRuntime = OpenCodeRuntime.layer.pipe(
        Layer.provide(
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              spawner
                .spawn(command)
                .pipe(Effect.tap((handle) => Deferred.succeed(spawned, handle))),
            ),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            OpenCodeServerLedger.OpenCodeServerLedger,
            OpenCodeServerLedger.OpenCodeServerLedger.of({
              track: (server) =>
                Effect.gen(function* () {
                  yield* (yield* Deferred.await(spawned)).exitCode.pipe(Effect.ignore);
                  yield* Deferred.succeed(recording, server.pid);
                  return yield* Effect.never;
                }),
            }),
          ),
        ),
      );

      const serverScope = yield* Scope.make();
      const starting = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.startOpenCodeServerProcess({ binaryPath, directory: tempDir, port: 4096 }),
        ),
        Effect.provideService(Scope.Scope, serverScope),
        Effect.provide(layerRuntime),
        Effect.forkChild,
      );
      const pgid = yield* Deferred.await(recording);
      yield* Effect.addFinalizer(() => killGroup(pgid));
      expect(groupExists(pgid)).toBe(true);

      yield* Fiber.interrupt(starting);
      yield* Scope.close(serverScope, Exit.void);

      expect(groupExists(pgid)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Runs on the test clock, which never advances here: a teardown that sleeps
  // out its grace instead of watching the group would never finish.
  it.effect("stops a running server as soon as its group exits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-stop-" });
      const binaryPath = path.join(tempDir, "opencode");
      // The background child shares the leader's group. The leader reaps it before exiting, so no
      // zombie keeps the group alive under an init that does not reap. The trap is set after the
      // fork: a child forked with the trap already set can swallow the signal before it execs.
      yield* fs.writeFileString(
        binaryPath,
        [
          "#!/bin/sh",
          "sleep 600 &",
          "trap 'wait; exit 0' TERM",
          'echo "opencode server listening on http://127.0.0.1:4096"',
          "wait",
          "",
        ].join("\n"),
      );
      yield* fs.chmod(binaryPath, 0o755);

      const tracked = yield* Deferred.make<number>();
      const layerRuntime = OpenCodeRuntime.layer.pipe(
        Layer.provide(
          Layer.succeed(
            OpenCodeServerLedger.OpenCodeServerLedger,
            OpenCodeServerLedger.OpenCodeServerLedger.of({
              track: (server) => Deferred.succeed(tracked, server.pid).pipe(Effect.as(Effect.void)),
            }),
          ),
        ),
      );

      const serverScope = yield* Scope.make();
      const server = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.startOpenCodeServerProcess({
            binaryPath,
            directory: tempDir,
            port: 4096,
            verify: () => Effect.succeed("1.0.0"),
          }),
        ),
        Effect.provideService(Scope.Scope, serverScope),
        Effect.provide(layerRuntime),
      );
      const pgid = yield* Deferred.await(tracked);
      yield* Effect.addFinalizer(() => killGroup(pgid));
      expect(yield* server.isRunning).toBe(true);

      yield* Scope.close(serverScope, Exit.void);

      expect(groupExists(pgid)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

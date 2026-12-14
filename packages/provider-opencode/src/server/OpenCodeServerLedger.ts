import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

const ProcessIdentity = Schema.Struct({ pid: Schema.Int, startTime: Schema.String });
type ProcessIdentity = typeof ProcessIdentity.Type;

const OpenCodeServerEntry = Schema.Struct({
  version: Schema.Literal(1),
  pgid: Schema.Int,
  pid: Schema.Int,
  startTime: Schema.String,
  command: Schema.String,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  port: Schema.Int,
  stateDir: Schema.String,
  owner: ProcessIdentity,
});
type OpenCodeServerEntry = typeof OpenCodeServerEntry.Type;
const OpenCodeServerEntryJson = Schema.fromJsonString(OpenCodeServerEntry);
const decodeEntry = Schema.decodeUnknownOption(OpenCodeServerEntryJson);
const encodeEntry = Schema.encodeEffect(OpenCodeServerEntryJson);

export class OpenCodeServerLedger extends Context.Service<
  OpenCodeServerLedger,
  {
    readonly track: (server: {
      readonly pid: number;
      readonly port: number;
      readonly args: ReadonlyArray<string>;
    }) => Effect.Effect<Effect.Effect<void>>;
  }
>()("@t3tools/provider-opencode/server/OpenCodeServerLedger") {}

const ENTRY_DIRECTORY = "opencode-servers";
const ENTRY_FILE = /^\d+\.json$/;
const STOP_POLL_INTERVAL = "50 millis";
const STOP_POLL_ATTEMPTS = 40;
const MAX_PS_OUTPUT_BYTES = 16 * 1024 * 1024;

interface ObservedProcess {
  readonly pid: number;
  readonly pgid: number;
  readonly startTime: string;
  readonly command: string;
  readonly zombie: boolean;
}

// ps lstart needs C locale and UTC for stable parsing.
const DARWIN_PS_LINE =
  /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.*)$/;

// Rows only from a ps that exited 0, printed nothing on stderr and printed only rows it could
// parse. Exit 1 with no output at all is how ps (macOS and procps) reports that nothing matched.
// Anything else proves nothing.
const readDarwinPs = (result: {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}): ReadonlyArray<ObservedProcess> | "none" | "unknown" => {
  if (result.stderr !== "") return "unknown";
  if (result.code === 1 && result.stdout === "") return "none";
  if (result.code !== 0) return "unknown";
  const rows: Array<ObservedProcess> = [];
  for (const line of result.stdout.split("\n")) {
    if (line.trim() === "") continue;
    const match = DARWIN_PS_LINE.exec(line);
    if (match === null) return "unknown";
    rows.push({
      pid: Number(match[1]),
      pgid: Number(match[2]),
      zombie: match[3]!.startsWith("Z"),
      startTime: match[4]!,
      command: match[5]!.trimEnd(),
    });
  }
  return rows.length === 0 ? "unknown" : rows;
};

// A wrapper's forked child keeps the wrapper's command line until it execs; the
// serve arguments survive the exec, so they identify the server either way.
const runsServe = (observed: ObservedProcess, args: ReadonlyArray<string>) =>
  observed.command.endsWith(` ${args.join(" ")}`);

const signalGroup = (pgid: number, signal: NodeJS.Signals) => {
  try {
    signalProcessGroup(pgid, signal);
  } catch {}
};

const processExists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
};

// A sandbox can refuse the spawn itself: Node then throws EPERM from spawn() instead of emitting
// "error", and the spawner raises the throw as a defect. Node names the syscall "spawn" or
// "spawn <file>".
const isSpawnRefused = (defect: unknown) =>
  Predicate.hasProperty(defect, "syscall") &&
  Predicate.isString(defect.syscall) &&
  /^spawn(?: |$)/.test(defect.syscall) &&
  Predicate.hasProperty(defect, "code") &&
  defect.code === "EPERM";

// A failed observation proves nothing about the process, so it is "unknown", never "absent".
type Observation = ObservedProcess | "absent" | "unknown";
const isObserved = (observation: Observation): observation is ObservedProcess =>
  typeof observation === "object";

const groupExists = (pgid: number) => {
  try {
    signalProcessGroup(pgid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
};

export const make = Effect.fn("OpenCodeServerLedger.make")(function* (input: {
  readonly stateDir: string;
  readonly ownerPid?: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const directory = path.join(input.stateDir, ENTRY_DIRECTORY);
  const recordable = platform === "linux" || platform === "darwin";

  // A process-group scan calls this for every /proc entry; avoid a span per process.
  const observeLinux = Effect.fnUntraced(function* (pid: number, group?: number) {
    const stat = yield* fs.readFileString(`/proc/${pid}/stat`);
    const fields = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/);
    const pgid = Number(fields[2]);
    const startTime = fields[19];
    if (!Number.isSafeInteger(pgid) || startTime === undefined) return undefined;
    if (group !== undefined && pgid !== group) return undefined;
    const cmdline = yield* fs.readFileString(`/proc/${pid}/cmdline`);
    return {
      pid,
      pgid,
      startTime,
      command: cmdline.replace(/\0$/, "").replaceAll("\0", " "),
      zombie: fields[0] === "Z",
    } satisfies ObservedProcess;
  });

  const psDarwin = Effect.fn("OpenCodeServerLedger.psDarwin")(
    function* (selection: ReadonlyArray<string>) {
      const child = yield* spawner.spawn(
        ChildProcess.make(
          "/bin/ps",
          ["-ww", "-o", "pid=,pgid=,stat=,lstart=,args=", ...selection],
          {
            env: { LC_ALL: "C", TZ: "UTC" },
            extendEnv: true,
            stdin: "ignore",
          },
        ),
      );
      const [stdout, stderr, code] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_PS_OUTPUT_BYTES }),
          collectUint8StreamText({ stream: child.stderr, maxBytes: MAX_PS_OUTPUT_BYTES }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (stdout.truncated || stderr.truncated) return "unknown" as const;
      return readDarwinPs({ code: Number(code), stdout: stdout.text, stderr: stderr.text });
    },
    Effect.scoped,
    Effect.timeout("5 seconds"),
  );

  // A refused spawn is a failed observation like any other.
  const unlessSpawnRefused =
    <A>(fallback: A) =>
    <R>(effect: Effect.Effect<A, never, R>) =>
      effect.pipe(
        Effect.catchDefect((defect) =>
          isSpawnRefused(defect) ? Effect.succeed(fallback) : Effect.die(defect),
        ),
      );

  const observe = (pid: number): Effect.Effect<Observation> => {
    if (platform === "linux") {
      return observeLinux(pid).pipe(
        Effect.map((found): Observation => found ?? "unknown"),
        Effect.catch((error) =>
          Effect.succeed<Observation>(error.reason._tag === "NotFound" ? "absent" : "unknown"),
        ),
      );
    }
    if (platform === "darwin") {
      return psDarwin(["-p", String(pid)]).pipe(
        Effect.map((found): Observation => {
          if (found === "none") return "absent";
          if (found === "unknown") return "unknown";
          return found.find((candidate) => candidate.pid === pid) ?? "unknown";
        }),
        Effect.orElseSucceed((): Observation => "unknown"),
        unlessSpawnRefused<Observation>("unknown"),
      );
    }
    return Effect.succeed("unknown");
  };

  const observeGroup = (pgid: number): Effect.Effect<ReadonlyArray<ObservedProcess>> => {
    if (platform === "linux") {
      return fs.readDirectory("/proc").pipe(
        Effect.flatMap((names) =>
          Effect.forEach(
            names.filter((name) => /^\d+$/.test(name)),
            (name) => observeLinux(Number(name), pgid).pipe(Effect.orElseSucceed(() => undefined)),
            { concurrency: 16 },
          ),
        ),
        Effect.map((found) => found.filter((candidate) => candidate !== undefined)),
        Effect.orElseSucceed(() => []),
      );
    }
    if (platform === "darwin") {
      return psDarwin(["-A"]).pipe(
        Effect.map((found) =>
          typeof found === "string" ? [] : found.filter((candidate) => candidate.pgid === pgid),
        ),
        Effect.orElseSucceed(() => []),
        unlessSpawnRefused<ReadonlyArray<ObservedProcess>>([]),
      );
    }
    return Effect.succeed([]);
  };

  // An owner that cannot be observed is gone only if its pid no longer exists at all.
  const ownerState = (identity: ProcessIdentity) =>
    observe(identity.pid).pipe(
      Effect.map((observed): "running" | "gone" | "unknown" => {
        if (observed === "unknown") return processExists(identity.pid) ? "unknown" : "gone";
        if (observed === "absent") return "gone";
        return !observed.zombie && observed.startTime === identity.startTime ? "running" : "gone";
      }),
    );

  const ownerPid = input.ownerPid ?? process.pid;
  const ownerProcess = yield* observe(ownerPid);
  const owner = isObserved(ownerProcess)
    ? { pid: ownerPid, startTime: ownerProcess.startTime }
    : undefined;

  const track: OpenCodeServerLedger["Service"]["track"] = Effect.fn("OpenCodeServerLedger.track")(
    function* (server) {
      if (!recordable) return Effect.void;
      const pgid = server.pid;
      const unrecorded = Effect.gen(function* () {
        if (groupExists(pgid)) {
          yield* Effect.logWarning(
            "Could not record an OpenCode server; it will keep running if this server crashes",
            { pid: pgid, port: server.port },
          );
        }
        return Effect.void;
      });
      // Without a proven owner nothing is recorded, so there is nothing to observe.
      if (owner === undefined) return yield* unrecorded;
      // Any live member identifies a leaderless group; pgid cannot be reused while members remain.
      const leader = yield* observe(pgid);
      const members =
        isObserved(leader) && !leader.zombie && leader.pgid === pgid
          ? [leader]
          : leader === "unknown"
            ? []
            : (yield* observeGroup(pgid)).filter((candidate) => !candidate.zombie);
      const member = members.find((candidate) => runsServe(candidate, server.args)) ?? members[0];
      if (member === undefined) return yield* unrecorded;
      const entryPath = path.join(directory, `${pgid}.json`);
      const entry: OpenCodeServerEntry = {
        version: 1,
        pgid,
        pid: member.pid,
        startTime: member.startTime,
        command: member.command,
        args: server.args,
        port: server.port,
        stateDir: input.stateDir,
        owner,
      };
      yield* writeFileStringAtomically({
        filePath: entryPath,
        contents: yield* encodeEntry(entry),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      return fs
        .remove(entryPath, { force: true })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not forget a stopped OpenCode server", { cause }),
          ),
        );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record an OpenCode server process", { cause }).pipe(
        Effect.as(Effect.void),
      ),
    ),
  );

  const waitForGroupExit = Effect.fnUntraced(function* (pgid: number) {
    for (let attempt = 0; attempt < STOP_POLL_ATTEMPTS && groupExists(pgid); attempt++) {
      yield* Effect.sleep(STOP_POLL_INTERVAL);
    }
  });

  // Signals only a group whose recorded member still has the same pid, start
  // time, and group and still has the same command line or serve arguments, so
  // a recycled pid is never touched. Returns whether the record may be forgotten,
  // which needs proof that the recorded group no longer exists.
  const stopOrphan = Effect.fn("OpenCodeServerLedger.stopOrphan")(function* (
    entry: OpenCodeServerEntry,
  ) {
    const observed = yield* observe(entry.pid);
    if (observed === "unknown") return !processExists(entry.pid) && !groupExists(entry.pgid);
    // A group that outlived its recorded member, or a pid now used by another process, cannot
    // be proven ours, but its pgid cannot be reused while the group exists.
    if (
      !isObserved(observed) ||
      observed.zombie ||
      observed.startTime !== entry.startTime ||
      observed.pgid !== entry.pgid ||
      (observed.command !== entry.command &&
        (entry.args === undefined || !runsServe(observed, entry.args)))
    ) {
      return !groupExists(entry.pgid);
    }
    yield* Effect.logInfo("Stopping an OpenCode server left by a previous T3 Code server", {
      pid: entry.pgid,
      port: entry.port,
    });
    signalGroup(entry.pgid, "SIGTERM");
    yield* waitForGroupExit(entry.pgid);
    // The group never emptied, so its pgid cannot have been reused.
    if (groupExists(entry.pgid)) {
      signalGroup(entry.pgid, "SIGKILL");
      yield* waitForGroupExit(entry.pgid);
    }
    if (!groupExists(entry.pgid)) return true;
    yield* Effect.logWarning(
      "Could not stop an OpenCode server left by a previous T3 Code server",
      {
        pid: entry.pgid,
        port: entry.port,
      },
    );
    return false;
  });

  const reapEntry = Effect.fn("OpenCodeServerLedger.reapEntry")(
    function* (entryPath: string) {
      const entry = decodeEntry(yield* fs.readFileString(entryPath));
      if (Option.isSome(entry) && entry.value.stateDir === input.stateDir) {
        if ((yield* ownerState(entry.value.owner)) !== "gone") return;
        if (!(yield* stopOrphan(entry.value))) return;
      }
      yield* fs.remove(entryPath, { force: true });
    },
    (effect, entryPath) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not clean up a recorded OpenCode server", { entryPath, cause }),
        ),
      ),
  );

  const reapOrphans = Effect.gen(function* () {
    const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(
      names.filter((name) => ENTRY_FILE.test(name)),
      (name) => reapEntry(path.join(directory, name)),
      { concurrency: "unbounded", discard: true },
    );
  });

  return { track, reapOrphans };
});

export const layer = (input: { readonly stateDir: string }) =>
  Layer.effect(
    OpenCodeServerLedger,
    Effect.gen(function* () {
      const ledger = yield* make(input);
      yield* ledger.reapOrphans.pipe(Effect.forkScoped);
      return OpenCodeServerLedger.of({ track: ledger.track });
    }),
  );

export const layerTest = Layer.succeed(
  OpenCodeServerLedger,
  OpenCodeServerLedger.of({
    track: Effect.fn("OpenCodeServerLedger.track")(function () {
      return Effect.succeed(Effect.void);
    }),
  }),
);

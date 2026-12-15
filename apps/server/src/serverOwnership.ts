// @effect-diagnostics nodeBuiltinImport:off - The ownership lock is a native SQLite handle held for the server's lifetime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import {
  BOOT_SERVICE_LAUNCHD_LABEL,
  BOOT_SERVICE_PLIST_FILE,
  BOOT_SERVICE_UNIT_FILE,
  bootServiceBaseDirOf,
} from "./cloud/bootService.ts";
import { ServiceLauncherHostProcess } from "./cloud/serviceLauncherClient.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STATE_FILE,
  compareExactServiceVersions,
  serviceStateActiveVersion,
} from "./cloud/serviceProtocol.ts";
import {
  legacyOwnerStartedBeforeRecord,
  legacyOwnerStartTimeCommand,
} from "./legacyServerOwner.ts";
import * as ProcessRunner from "./processRunner.ts";
import { isLockHeld, OWNER_LOCK_FILE, ownerLockPath } from "./validatedOwner.ts";
import {
  clearPersistedServerRuntimeState,
  isProcessAlive,
  persistServerRuntimeState,
  readPersistedServerRuntimeState,
  type PersistedServerRuntimeState,
} from "./serverRuntimeState.ts";

export class ServerAlreadyRunningError extends Schema.TaggedError<ServerAlreadyRunningError>()(
  "ServerAlreadyRunningError",
  { stateDir: Schema.String },
) {
  // Distinct exit codes let supervisors stop restarting an already-owned server.
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    return `A T3 Code server already owns ${this.stateDir}. Stop that server, or use a separate T3 home and pair with it, then retry. No server was stopped. server-owner.sqlite is the ownership lock; do not delete it while a server is running.`;
  }
}

export class OlderBootServiceError extends Schema.TaggedError<OlderBootServiceError>()(
  "OlderBootServiceError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    return `A T3 Code background service set up for ${this.baseDir} may still run a release without the ownership lock. On that machine, try \`t3 update\` and let it restart (or run \`t3 service restart\` if the update is already installed). If the older launcher cannot update, run \`t3 service uninstall\`, then reinstall with \`t3 service install\` from a current CLI. You can also leave the service uninstalled. Pass \`--base-dir ${this.baseDir}\` to each command, and use \`npx t3@latest\` if \`t3\` is not installed or is outdated. Then retry. No server was stopped.`;
  }
}

export class ServerOwnershipError extends Schema.TaggedError<ServerOwnershipError>()(
  "ServerOwnershipError",
  { stateDir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not acquire server ownership of ${this.stateDir}.`;
  }
}

const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

// Pre-lock servers publish only runtime state; require start-time proof of PID reuse before treating it as stale.
const legacyOwnerIsLive = Effect.fn("legacyOwnerIsLive")(function* (
  state: PersistedServerRuntimeState,
) {
  if (!isProcessAlive(state.pid)) return false;
  const recordedAt = Date.parse(state.startedAt);
  if (!Number.isFinite(recordedAt)) return true;
  const platform = yield* HostProcess.Platform;
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({
      ...legacyOwnerStartTimeCommand(state.pid, platform, yield* HostProcess.Environment),
      timeout: Duration.seconds(2),
      maxOutputBytes: 16_384,
    })
    .pipe(Effect.option);
  return legacyOwnerStartedBeforeRecord(
    Option.isSome(result) && result.value.code === 0 ? result.value.stdout : undefined,
    recordedAt,
    platform,
  );
});

// Pre-lock services become invisible when another server replaces their runtime
// record. Unreadable configuration or an unavailable manager allows startup.
const olderBootServiceHome = Effect.fn("olderBootServiceHome")(
  function* (stateDir: string) {
    if (
      (yield* ServiceLauncherHostProcess).connected &&
      (yield* HostProcess.Environment)[SERVICE_LAUNCHER_CONTEXT_ENV] !== undefined
    ) {
      return undefined;
    }
    const platform = yield* HostProcess.Platform;
    const uid = yield* HostProcess.UserId;
    if (platform !== "linux" && (platform !== "darwin" || uid === undefined)) return undefined;

    const homeDir = yield* HostProcess.HomeDirectory;
    const fs = yield* FileSystem.FileSystem;
    const runner = yield* ProcessRunner.ProcessRunner;
    const unitPath =
      platform === "darwin"
        ? NodePath.join(homeDir, "Library", "LaunchAgents", BOOT_SERVICE_PLIST_FILE)
        : NodePath.join(homeDir, ".config", "systemd", "user", BOOT_SERVICE_UNIT_FILE);
    const baseDir = bootServiceBaseDirOf(yield* fs.readFileString(unitPath));
    if (
      baseDir === undefined ||
      (yield* fs.realPath(NodePath.join(baseDir, "userdata"))) !== (yield* fs.realPath(stateDir))
    ) {
      return undefined;
    }
    const runtimeDir = NodePath.join(baseDir, "runtime");
    const version = serviceStateActiveVersion(
      yield* fs.readFileString(NodePath.join(runtimeDir, SERVICE_STATE_FILE)),
    );
    if (version === undefined) return undefined;
    const run = (command: string, args: ReadonlyArray<string>) =>
      runner.run({ command, args, timeout: Duration.seconds(5), maxOutputBytes: 65_536 });
    let loaded: boolean;
    if (platform === "darwin") {
      loaded =
        (yield* run("launchctl", ["print", `gui/${uid}/${BOOT_SERVICE_LAUNCHD_LABEL}`])).code === 0;
      if (!loaded) {
        const disabled = yield* run("launchctl", ["print-disabled", `gui/${uid}`]);
        // Older macOS versions print `true` instead of `disabled`.
        if (
          disabled.code !== 0 ||
          disabled.stdout.includes(`"${BOOT_SERVICE_LAUNCHD_LABEL}" => disabled`) ||
          disabled.stdout.includes(`"${BOOT_SERVICE_LAUNCHD_LABEL}" => true`)
        )
          return undefined;
      }
    } else {
      const active = yield* run("systemctl", ["--user", "is-active", BOOT_SERVICE_UNIT_FILE]);
      // A unit waiting out its Restart= delay is activating, with exit code 3.
      loaded = active.code === 0 || (active.code === 3 && active.stdout.trim() === "activating");
      if (!loaded) {
        const enabled = yield* run("systemctl", ["--user", "is-enabled", BOOT_SERVICE_UNIT_FILE]);
        if (enabled.code !== 0 || enabled.stdout.trim() !== "enabled") return undefined;
      }
    }
    // A deferred update names the staged runtime, not the loaded service's runtime.
    if (loaded && (yield* fs.exists(NodePath.join(runtimeDir, SERVICE_RESTART_PENDING_FILE)))) {
      return baseDir;
    }
    // Stable 0.1.0 shipped the ownership lock. Earlier lock-aware prereleases
    // are conservatively refused because older runtimes expose no capability marker.
    return compareExactServiceVersions(version, "0.1.0") < 0 ? baseDir : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

const ownershipLockPath = (stateDir: string) => NodePath.join(stateDir, "server-owner.sqlite");

/**
 * The lock is an exclusive transaction on `server-owner.sqlite`, which never
 * holds data and must never be unlinked: the OS releases it when the process
 * exits, even on SIGKILL, so a crashed owner never blocks the next start.
 */
const openOwnershipLock = (stateDir: string, lockPath = ownershipLockPath(stateDir)) =>
  Effect.try({
    try: () => {
      NodeFS.mkdirSync(stateDir, { recursive: true });
      let before = NodeFS.statSync(lockPath, { bigint: true, throwIfNoEntry: false });
      if (before === undefined) {
        NodeFS.closeSync(NodeFS.openSync(lockPath, "a", 0o644));
        before = NodeFS.statSync(lockPath, { bigint: true });
      }
      const db = new NodeSqlite.DatabaseSync(lockPath);
      try {
        // An idle service launcher probes this lock for a moment; wait out that probe. The lock
        // never holds data, so it keeps its journal in memory: no -journal file beside it.
        db.exec("PRAGMA busy_timeout = 250; PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE;");
        const identity = NodeFS.statSync(lockPath, { bigint: true });
        return {
          db,
          identity,
          replacedDuringAcquire: before.dev !== identity.dev || before.ino !== identity.ino,
        };
      } catch (cause) {
        db.close();
        throw cause;
      }
    },
    catch: (cause) =>
      isSqliteBusy(cause)
        ? new ServerAlreadyRunningError({ stateDir })
        : new ServerOwnershipError({ stateDir, cause }),
  });

/** Whether a running server holds the ownership lock. Read-only, so it never creates the lock file. */
export const isServerOwnershipHeld = (statePath: string): boolean =>
  isLockHeld(ownershipLockPath(NodePath.dirname(statePath)));

/** A crashed owner leaves its owner-id lock and journal; only the current owner removes them. */
const removeStaleOwnerLocks = (stateDir: string, ownerId: string) =>
  Effect.sync(() => {
    for (const entry of NodeFS.readdirSync(stateDir)) {
      const lock = OWNER_LOCK_FILE.exec(entry)?.[1];
      if (lock === undefined) continue;
      const lockPath = NodePath.join(stateDir, lock);
      if (lockPath === ownerLockPath(stateDir, ownerId) || isLockHeld(lockPath)) continue;
      NodeFS.rmSync(NodePath.join(stateDir, entry), { force: true });
    }
  }).pipe(Effect.ignore({ log: true }));

export type ValidatedDatabaseRecord = NonNullable<PersistedServerRuntimeState["validatedDatabase"]>;

/** Returned only while this process holds the ownership lock, for work that must run under it. */
export interface HeldOwnership {
  readonly stateDir: string;
  /** Tells later CLI commands that this owner checked its database before opening it. */
  readonly recordValidatedDatabase: (record: ValidatedDatabaseRecord) => Effect.Effect<void>;
}

/** The ownership this process holds while a CLI command changes state locally. */
export class CurrentOwnership extends Context.Service<CurrentOwnership, HeldOwnership>()(
  "t3/serverOwnership/CurrentOwnership",
) {}

const locksHeldByThisProcess = new Map<string, HeldOwnership>();

/** Hold only the ownership lock until the scope closes, without claiming the runtime state. */
export const holdServerOwnershipLock = Effect.fn("holdServerOwnershipLock")(function* (
  statePath: string,
) {
  const stateDir = NodePath.dirname(statePath);
  // A CLI or doctor never publishes runtime state, so no other process ever trusts its open.
  const held: HeldOwnership = { stateDir, recordValidatedDatabase: () => Effect.void };
  yield* Effect.acquireRelease(
    openOwnershipLock(stateDir).pipe(
      Effect.tap(() => Effect.sync(() => locksHeldByThisProcess.set(stateDir, held))),
    ),
    ({ db }) =>
      Effect.sync(() => {
        locksHeldByThisProcess.delete(stateDir);
        db.close();
      }),
  );
  return held;
});

/**
 * The lock this process already holds through `holdServerOwnershipLock`, for example for a CLI's
 * own database connection. A second lock in the same process would refuse itself.
 */
export const lockHeldByThisProcess = (statePath: string): HeldOwnership | undefined =>
  locksHeldByThisProcess.get(NodePath.dirname(statePath));

/**
 * Servers from before the ownership lock never take it, so holding it does not keep them out:
 * refuses while one may still run, and returns the runtime record it read.
 */
export const requireNoPreLockOwner = Effect.fn("requireNoPreLockOwner")(function* (
  statePath: string,
) {
  const stateDir = NodePath.dirname(statePath);
  const previous = yield* readPersistedServerRuntimeState(statePath).pipe(
    Effect.orElseSucceed(() => Option.none<PersistedServerRuntimeState>()),
  );
  if (
    Option.isSome(previous) &&
    previous.value.ownerId === undefined &&
    (yield* legacyOwnerIsLive(previous.value))
  ) {
    return yield* new ServerAlreadyRunningError({ stateDir });
  }
  const olderServiceHome = yield* olderBootServiceHome(stateDir);
  if (olderServiceHome !== undefined) {
    return yield* new OlderBootServiceError({ baseDir: olderServiceHome });
  }
  return previous;
});

/**
 * Hold an exclusive lock on the state directory until the scope closes. Nothing else is written
 * until `claim`, so a start refused before it leaves the directory as it found it, apart from an
 * empty lock file.
 */
export const lockServerOwnership = Effect.fn("lockServerOwnership")(function* (statePath: string) {
  const stateDir = NodePath.dirname(statePath);
  const random = yield* SecureRandom.SecureRandom;
  const ownerId = yield* random
    .uuidV4()
    .pipe(Effect.mapError((cause) => new ServerOwnershipError({ stateDir, cause })));
  const lockPath = ownershipLockPath(stateDir);
  const lock = yield* Effect.acquireRelease(openOwnershipLock(stateDir), ({ db }) =>
    readPersistedServerRuntimeState(statePath).pipe(
      Effect.flatMap((state) =>
        Option.isSome(state) && state.value.ownerId === ownerId
          ? clearPersistedServerRuntimeState(statePath)
          : Effect.void,
      ),
      Effect.ignore({ log: true }),
      Effect.ensuring(Effect.sync(() => db.close())),
    ),
  );

  const previous = yield* requireNoPreLockOwner(statePath);
  let claimed = false;
  const claim = Effect.gen(function* () {
    // Readers trust a record only while its owner-id lock is held; this one is before any record.
    yield* Effect.acquireRelease(
      openOwnershipLock(stateDir, ownerLockPath(stateDir, ownerId)),
      ({ db }) =>
        Effect.sync(() => {
          db.close();
          NodeFS.rmSync(ownerLockPath(stateDir, ownerId), { force: true });
        }),
    );
    yield* removeStaleOwnerLocks(stateDir, ownerId);
    if (Option.isSome(previous) && previous.value.validatedDatabase !== undefined) {
      const { validatedDatabase: _stale, ...rest } = previous.value;
      yield* persistServerRuntimeState({ path: statePath, state: rest }).pipe(
        Effect.mapError((cause) => new ServerOwnershipError({ stateDir, cause })),
      );
    }
    claimed = true;
  });

  yield* Effect.gen(function* () {
    let lost = lock.replacedDuringAcquire;
    let statWarningLogged = false;
    while (!lost) {
      yield* Effect.sleep("5 seconds");
      // Closing another descriptor for this inode releases SQLite's POSIX locks. Stat by path only.
      const current = yield* Effect.sync(() => {
        try {
          return NodeFS.statSync(lockPath, { bigint: true, throwIfNoEntry: false });
        } catch (cause) {
          return cause instanceof Error && "code" in cause ? String(cause.code) : "unknown";
        }
      });
      if (typeof current === "string") {
        if (!statWarningLogged) {
          yield* Effect.logWarning(
            `Cannot check server ownership lock at ${lockPath} (${current}).`,
          );
          statWarningLogged = true;
        }
        continue;
      }
      statWarningLogged = false;
      lost =
        current === undefined ||
        current.dev !== lock.identity.dev ||
        current.ino !== lock.identity.ino;
    }
    yield* Effect.logError(
      `Server ownership lock at ${lockPath} was deleted or replaced. Another server may now share this T3 home. Stop any other server using this home, then restart this server. Do not delete server-owner.sqlite while a server is running.`,
    );
  }).pipe(Effect.forkScoped);

  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  let validatedDatabase: ValidatedDatabaseRecord | undefined;
  let published: PersistedServerRuntimeState | undefined;
  // A record names this owner only once its owner-id lock is held, or no reader can trust it.
  const requireClaimed = Effect.suspend(() =>
    claimed
      ? Effect.void
      : Effect.die(new Error(`Server ownership of ${stateDir} was used before it was claimed`)),
  );
  const write = (state: PersistedServerRuntimeState) => {
    published = state;
    return persistServerRuntimeState({
      path: statePath,
      state: {
        ...state,
        ownerId,
        ...(validatedDatabase === undefined ? {} : { validatedDatabase }),
      },
    });
  };
  const publish = (state: PersistedServerRuntimeState) =>
    requireClaimed.pipe(Effect.andThen(Effect.suspend(() => write(state))));
  return {
    stateDir,
    claim,
    publish,
    recordValidatedDatabase: (record: ValidatedDatabaseRecord) =>
      requireClaimed.pipe(
        Effect.andThen(
          Effect.suspend(() => {
            validatedDatabase = record;
            return published === undefined ? Effect.void : write(published);
          }).pipe(
            Effect.provide(services),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to record the validated database", { cause }),
            ),
          ),
        ),
      ),
  } satisfies HeldOwnership & { readonly claim: unknown; readonly publish: unknown };
});

/** Lock and claim the state directory until the scope closes. */
export const acquireServerOwnership = Effect.fn("acquireServerOwnership")(function* (
  statePath: string,
) {
  const { claim, ...ownership } = yield* lockServerOwnership(statePath);
  yield* claim;
  return ownership;
});

/**
 * Lets only a fresh store, or one exactly on the pinned manifest as seen through its committed WAL,
 * reach a writable open. Everything else is refused with no byte of it or its companions changed.
 */
// @effect-diagnostics nodeBuiltinImport:off - Effect has no bigint lstat, no clone flags for copyFile and no realpath of a missing file's directory.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { importLegacyDatabase, type V2DatabaseImportError } from "./initializeV2Database.ts";
import { inspectSchema } from "./SchemaManifest.ts";
import { classifyInspectedSchema } from "./SchemaManifestPreflight.ts";

const COMPANIONS = ["-wal", "-journal", "-shm"] as const;
type Companion = (typeof COMPANIONS)[number];

/** Only the guard's own snapshot directories start with this; nothing else beside the store does. */
export const SNAPSHOT_PREFIX = ".schema-guard-";
const SNAPSHOT_NAME = "store.sqlite";

const UNCHANGED = "The database and the files beside it were not changed.";

export type GuardRefusal =
  | "known-upgradable"
  | "partial"
  | "future"
  | "unknown"
  | "drift"
  | "empty-schema"
  | "damaged"
  | "aliased"
  | "orphan-companion"
  | "rollback-journal"
  | "ambiguous-import"
  | "changed"
  | "insufficient-space";

const describeReasons = (reasons: ReadonlyArray<string>) =>
  reasons.length <= 8
    ? reasons.join("; ")
    : `${reasons.slice(0, 8).join("; ")}; and ${reasons.length - 8} more`;

export class DatabaseGuardRefusedError extends Schema.TaggedError<DatabaseGuardRefusedError>()(
  "DatabaseGuardRefusedError",
  {
    dbPath: Schema.String,
    classification: Schema.String,
    variant: Schema.NullOr(Schema.String),
    reasons: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    const db = this.dbPath;
    const details = describeReasons(this.reasons);
    switch (this.classification as GuardRefusal) {
      case "known-upgradable":
        return `Refused (known-upgradable): the T3 Code database at ${db} has an older migration history (${this.variant}), and this build opens only its own schema. ${UNCHANGED} To upgrade it offline: stop T3 Code; take a consistent copy with \`sqlite3 "${db}" ".backup '<copy>'"\` or \`VACUUM INTO '<copy>'\`; run \`node apps/server/scripts/schema-convert.ts <copy> <new destination> --copied-with sqlite-backup\` (\`--copied-with vacuum-into\` for a VACUUM INTO copy); switch to the new destination only after the converter reports it verified.`;
      case "damaged":
        return `Refused (damaged): the T3 Code database at ${db} is damaged or is not a SQLite database, so T3 Code cannot start. ${UNCHANGED} To recover, quit T3 Code, then move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. T3 Code creates a new database on the next start.`;
      case "aliased":
        return `Refused (aliased): ${details}. Aliased databases are not supported; point T3 Code at the real file. ${UNCHANGED}`;
      case "orphan-companion":
        return `Refused (orphan-companion): the T3 Code database at ${db} is missing or empty, but ${details}. That file may hold the only copy of recent changes, so T3 Code will not start a new database over it. Move it aside or restore the database, then retry. ${UNCHANGED}`;
      case "rollback-journal":
        return `Refused (rollback-journal): ${db}-journal is not empty and may hold an unfinished transaction, so T3 Code did not open the database. ${UNCHANGED}`;
      case "ambiguous-import":
        return `Refused (ambiguous-import): ${db} is an empty file beside a V1 database (state.sqlite), so T3 Code cannot tell whether to import V1 or start fresh. Remove the empty file to import V1, then retry. ${UNCHANGED}`;
      case "changed":
        return `Refused (changed): the T3 Code database at ${db} changed while T3 Code was checking it (${details}). Another program may be using it; close that program and retry. T3 Code did not open the database.`;
      case "insufficient-space":
        return `Refused (insufficient-space): there is not enough free disk space beside ${db} to check a private copy of it. Free up space and retry. ${UNCHANGED}`;
      case "empty-schema":
        return `Refused (empty-schema): ${db} is a SQLite file with no tables, which is not a new database. Move it aside to start fresh. ${UNCHANGED}`;
      case "partial":
      case "future":
      case "unknown":
      case "drift":
        return `Refused (${this.classification}): the T3 Code database at ${db} ${
          {
            partial: "stopped partway through this build's migrations",
            future: "comes from a newer T3 Code build",
            unknown: "has a migration history this build does not recognize",
            drift: "has this build's migration history, but its schema differs",
          }[this.classification as "partial" | "future" | "unknown" | "drift"]
        }, so this build will not open it. ${UNCHANGED} Details: ${details}.`;
    }
  }
}

const refuse = (
  dbPath: string,
  classification: GuardRefusal,
  reasons: ReadonlyArray<string>,
  variant: string | null = null,
) => new DatabaseGuardRefusedError({ dbPath, classification, variant, reasons: [...reasons] });

interface FileIdentity {
  readonly symlink: boolean;
  readonly regular: boolean;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

type Observation = Readonly<Record<"" | Companion, FileIdentity | null>>;

const sameIdentity = (a: FileIdentity | null, b: FileIdentity | null) =>
  a === null || b === null
    ? a === b
    : a.dev === b.dev &&
      a.ino === b.ino &&
      a.size === b.size &&
      a.mtimeNs === b.mtimeNs &&
      a.ctimeNs === b.ctimeNs;

const isEmpty = (file: FileIdentity | null) => file === null || file.size === 0n;

const errorCode = (cause: unknown) =>
  Predicate.isObject(cause) && "code" in cause ? String(cause.code) : undefined;

// lstat, so a symlink, dangling or not, is seen as one and never followed.
const lstat = (dbPath: string, file: string) =>
  Effect.tryPromise({
    try: async (): Promise<FileIdentity | null> => {
      try {
        const stats = await NodeFSP.lstat(file, { bigint: true });
        return {
          symlink: stats.isSymbolicLink(),
          regular: stats.isFile(),
          dev: stats.dev,
          ino: stats.ino,
          size: stats.size,
          mtimeNs: stats.mtimeNs,
          ctimeNs: stats.ctimeNs,
        };
      } catch (cause) {
        if (errorCode(cause) === "ENOENT") return null;
        throw cause;
      }
    },
    catch: (cause) =>
      refuse(dbPath, "unknown", [`${file} could not be read (${errorCode(cause)})`]),
  });

const observe = Effect.fn("DatabaseGuard.observe")(function* (dbPath: string) {
  const main = yield* lstat(dbPath, dbPath);
  const companions: Partial<Record<Companion, FileIdentity | null>> = {};
  for (const suffix of COMPANIONS) companions[suffix] = yield* lstat(dbPath, `${dbPath}${suffix}`);
  return { "": main, ...companions } as Observation;
});

/** Each original that is not as it was, by name. `-shm` is never copied, so only main and journals count. */
const changesSince = (dbPath: string, before: Observation, after: Observation) =>
  (["", "-wal", "-journal"] as const).flatMap((suffix) =>
    sameIdentity(before[suffix], after[suffix]) ? [] : [`${dbPath}${suffix} changed`],
  );

export type GuardedKind = "fresh" | "import-v1" | "current";

export class GuardedDatabase extends Context.Service<
  GuardedDatabase,
  {
    /** The store's path, in its directory's real location. */
    readonly dbPath: string;
    readonly kind: GuardedKind;
    /**
     * Imports a V1 database when one is due, then re-checks every original against what the guard
     * saw. Run immediately before the writable open, still under ownership.
     */
    readonly prepareOpen: Effect.Effect<void, DatabaseGuardRefusedError | V2DatabaseImportError>;
    /** Records the opened store for CLI commands that come while this process owns it. */
    readonly recordOpened: Effect.Effect<void>;
  }
>()("t3/persistence/DatabaseGuard/GuardedDatabase") {}

export type CopyMode = "clone-or-copy" | "clone" | "copy";

export interface GuardOptions {
  /** Benchmarks force a clone or a full copy; the default clones where the filesystem can. */
  readonly copyMode?: CopyMode;
  /** For tests: stands in for `fs.copyFile`, to simulate a full disk. */
  readonly copyFile?: (source: string, destination: string, mode: number) => Promise<void>;
  /** For tests: runs once the snapshot exists, before it is read. */
  readonly afterSnapshot?: (snapshotDirectory: string) => Effect.Effect<void>;
}

const COPY_FLAGS: Record<CopyMode, number> = {
  "clone-or-copy": NodeFS.constants.COPYFILE_FICLONE,
  clone: NodeFS.constants.COPYFILE_FICLONE_FORCE,
  copy: 0,
};

// SQLITE_CORRUPT and SQLITE_NOTADB; node:sqlite reports extended codes whose low byte is the primary code.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

export const isDamagedDatabase = (error: SqlError.SqlError): boolean => {
  const seen = new Set<unknown>();
  let cause: unknown = error.cause;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (typeof cause.errcode === "number" && DAMAGED_SQLITE_CODES.has(cause.errcode & 0xff)) {
      return true;
    }
    cause = cause.cause;
  }
  return false;
};

/** Reads a file this process alone knows, never an original: even a read-only open writes `-shm`. */
const classifyPrivateFile = Effect.fn("DatabaseGuard.classifyPrivateFile")(function* (
  dbPath: string,
  file: string,
) {
  const observed = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(inspectSchema());
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: file, readonly: true })),
    Effect.catchIf(SqlError.isSqlError, (error) =>
      Effect.fail(
        isDamagedDatabase(error)
          ? refuse(dbPath, "damaged", [error.message])
          : refuse(dbPath, "unknown", [`its schema could not be read: ${error.message}`]),
      ),
    ),
  );
  return classifyInspectedSchema(observed);
});

// Pinned to this build's SchemaManifest.json: a later migration must update the manifest and this
// rule together, or every store it writes is refused on the next start.
/** Passes only an exact `current`; names everything else as a refusal class. */
const requireCurrent = Effect.fn("DatabaseGuard.requireCurrent")(function* (
  dbPath: string,
  file: string,
) {
  const preflight = yield* classifyPrivateFile(dbPath, file);
  const { classification, differences, reasons, variant } = preflight;
  if (classification === "current") return;
  if (classification === "fresh") {
    return yield* refuse(dbPath, "empty-schema", ["no ledger and no schema objects"]);
  }
  const ledgerMatches =
    differences !== null &&
    differences.ledger.missing.length === 0 &&
    differences.ledger.extra.length === 0 &&
    differences.ledger.renamed.length === 0 &&
    differences.duplicates.ledgerIds.length === 0;
  const refusal: GuardRefusal =
    classification === "unknown" && ledgerMatches
      ? "drift"
      : classification === "untrusted-copy"
        ? "unknown"
        : classification;
  return yield* refuse(dbPath, refusal, reasons, variant);
});

/** A killed run leaves its snapshot; under ownership no other guard can be using one. */
const removeAbandonedSnapshots = Effect.fn("DatabaseGuard.removeAbandonedSnapshots")(
  function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* fs.readDirectory(directory);
    for (const entry of entries) {
      if (entry.startsWith(SNAPSHOT_PREFIX)) {
        yield* fs.remove(path.join(directory, entry), { recursive: true });
      }
    }
  },
  Effect.ignore({ log: true }),
);

const copyOriginal = (dbPath: string, options: GuardOptions, source: string, destination: string) =>
  Effect.tryPromise({
    try: () =>
      (options.copyFile ?? NodeFSP.copyFile)(
        source,
        destination,
        COPY_FLAGS[options.copyMode ?? "clone-or-copy"],
      ),
    catch: (cause) =>
      errorCode(cause) === "ENOSPC" || errorCode(cause) === "EDQUOT"
        ? refuse(dbPath, "insufficient-space", [`copying ${source} failed (${errorCode(cause)})`])
        : refuse(dbPath, "unknown", [`${source} could not be copied (${errorCode(cause)})`]),
  });

// Exclusion is the ownership lock on server-owner.sqlite, not a lock on the store: it keeps out
// cooperating T3 processes only. A process that ignores it (an older binary, a manual sqlite3)
// can still change the files; the identity re-check before the open narrows that window only.
/**
 * Checks the store under the ownership the caller holds. When it is current, `use` gets a private
 * snapshot of it (main file and WAL, copied byte for byte), which is removed afterwards on every
 * path; for a fresh store it gets null. The originals are never opened with SQLite here.
 */
export const withGuardedSnapshot = Effect.fn("DatabaseGuard.withGuardedSnapshot")(function* <
  A,
  E,
  R,
>(
  configuredPath: string,
  _ownership: ServerOwnership.HeldOwnership,
  use: (input: {
    readonly dbPath: string;
    readonly kind: GuardedKind;
    readonly snapshot: string | null;
    readonly recheck: Effect.Effect<void, DatabaseGuardRefusedError>;
  }) => Effect.Effect<A, E, R>,
  options: GuardOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.realPath(path.dirname(path.resolve(configuredPath)));
  const dbPath = path.join(directory, path.basename(configuredPath));
  yield* removeAbandonedSnapshots(directory);

  const seen = yield* observe(dbPath);
  const recheck = observe(dbPath).pipe(
    Effect.flatMap((now) => {
      const changes = changesSince(dbPath, seen, now);
      return changes.length === 0 ? Effect.void : Effect.fail(refuse(dbPath, "changed", changes));
    }),
  );

  const aliased = (["", ...COMPANIONS] as const).filter((suffix) => seen[suffix]?.symlink);
  if (aliased.length > 0) {
    return yield* refuse(
      dbPath,
      "aliased",
      aliased.map((suffix) => `${dbPath}${suffix} is a symbolic link`),
    );
  }
  const irregular = (["", ...COMPANIONS] as const).filter(
    (suffix) => seen[suffix] !== null && !seen[suffix]?.regular,
  );
  if (irregular.length > 0) {
    return yield* refuse(
      dbPath,
      "unknown",
      irregular.map((suffix) => `${dbPath}${suffix} is not a regular file`),
    );
  }

  if (isEmpty(seen[""])) {
    const filled = COMPANIONS.filter((suffix) => !isEmpty(seen[suffix]));
    if (filled.length > 0) {
      return yield* refuse(
        dbPath,
        "orphan-companion",
        filled.map((suffix) => `${dbPath}${suffix} is not empty`),
      );
    }
    const legacy = path.join(directory, "state.sqlite");
    const importDue = legacy !== dbPath && (yield* fs.exists(legacy));
    if (importDue && seen[""] !== null) {
      return yield* refuse(dbPath, "ambiguous-import", [`${dbPath} is empty beside ${legacy}`]);
    }
    return yield* use({
      dbPath,
      kind: importDue ? "import-v1" : "fresh",
      snapshot: null,
      recheck,
    });
  }

  if (!isEmpty(seen["-journal"])) {
    return yield* refuse(dbPath, "rollback-journal", [`${dbPath}-journal is not empty`]);
  }

  return yield* Effect.acquireUseRelease(
    fs.makeTempDirectory({ directory, prefix: SNAPSHOT_PREFIX }),
    (snapshotDirectory) =>
      Effect.gen(function* () {
        const snapshot = path.join(snapshotDirectory, SNAPSHOT_NAME);
        yield* copyOriginal(dbPath, options, dbPath, snapshot);
        if (seen["-wal"] !== null) {
          yield* copyOriginal(dbPath, options, `${dbPath}-wal`, `${snapshot}-wal`);
        }
        yield* options.afterSnapshot?.(snapshotDirectory) ?? Effect.void;
        // What was copied must be what the originals still are.
        yield* recheck;
        yield* requireCurrent(dbPath, snapshot);
        return yield* use({ dbPath, kind: "current", snapshot, recheck });
      }),
    (snapshotDirectory) =>
      fs.remove(snapshotDirectory, { recursive: true }).pipe(Effect.ignore({ log: true })),
  );
});

/** The guard for an open by the process that holds `ownership`; see `GuardedDatabase`. */
export const guardDatabase = Effect.fn("DatabaseGuard.guardDatabase")(function* (
  configuredPath: string,
  ownership: ServerOwnership.HeldOwnership,
  options: GuardOptions = {},
) {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | Digest.Digest>();
  const { dbPath, kind, recheck } = yield* withGuardedSnapshot(
    configuredPath,
    ownership,
    (checked) => Effect.succeed(checked),
    options,
  );

  const importV1 = Effect.gen(function* () {
    yield* recheck;
    const published = yield* importLegacyDatabase(dbPath, (file) => requireCurrent(dbPath, file));
    // The store is now the published file, with nothing beside it, and only that may be opened.
    const now = yield* observe(dbPath);
    const main = now[""];
    const changes = [
      ...(main !== null && main.dev === published.dev && main.ino === published.ino
        ? []
        : [`${dbPath} changed after the V1 import`]),
      ...COMPANIONS.filter((suffix) => !isEmpty(now[suffix])).map(
        (suffix) => `${dbPath}${suffix} appeared during the V1 import`,
      ),
    ];
    if (changes.length > 0) return yield* refuse(dbPath, "changed", changes);
  });

  const prepareOpen = (kind === "import-v1" ? importV1 : recheck).pipe(
    Effect.asVoid,
    Effect.provide(services),
    Effect.withSpan("DatabaseGuard.prepareOpen"),
  );

  const recordOpened = lstat(dbPath, dbPath).pipe(
    Effect.flatMap((opened) =>
      opened === null
        ? Effect.void
        : ownership.recordValidatedDatabase({
            path: dbPath,
            dev: String(opened.dev),
            ino: String(opened.ino),
          }),
    ),
    Effect.ignore({ log: true }),
  );

  return GuardedDatabase.of({ dbPath, kind, prepareOpen, recordOpened });
});

/**
 * The server's start: ownership first, then the guard under it, before the V1 import and any open.
 * Ownership stays with the caller's scope.
 */
export const acquireOwnershipAndGuard = Effect.fn("DatabaseGuard.acquireOwnershipAndGuard")(
  function* (
    config: { readonly dbPath: string; readonly serverRuntimeStatePath: string },
    options: GuardOptions = {},
  ) {
    const ownership = yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath);
    const guarded = yield* guardDatabase(config.dbPath, ownership, options);
    return { ownership, guarded };
  },
);

/** For a CLI command that changes state locally, under the ownership it already holds. */
export const layerCurrentOwnership = Layer.effect(
  GuardedDatabase,
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    return yield* guardDatabase(dbPath, yield* ServerOwnership.CurrentOwnership);
  }),
);

/**
 * Whether the running server that owns the state directory recorded that it checked and opened
 * this very file. Ownership alone is not enough: a server holds it before its guard finishes.
 */
export const ownerValidatedDatabase = Effect.fn("DatabaseGuard.ownerValidatedDatabase")(
  function* (configuredPath: string, serverRuntimeStatePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const owner = yield* readPersistedServerRuntimeState(serverRuntimeStatePath);
    if (Option.isNone(owner) || !isProcessAlive(owner.value.pid)) return false;
    const record = owner.value.validatedDatabase;
    if (record === undefined) return false;
    const directory = yield* fs.realPath(path.dirname(path.resolve(configuredPath)));
    const dbPath = path.join(directory, path.basename(configuredPath));
    const now = yield* lstat(dbPath, dbPath);
    return (
      now !== null &&
      !now.symlink &&
      record.path === dbPath &&
      record.dev === String(now.dev) &&
      record.ino === String(now.ino)
    );
  },
  Effect.orElseSucceed(() => false),
);

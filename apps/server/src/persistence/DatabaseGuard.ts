/**
 * Lets only a fresh store, or one exactly on the pinned manifest as seen through its committed WAL,
 * reach a writable open. Everything else is refused with no byte of it or its companions changed.
 */
// @effect-diagnostics nodeBuiltinImport:off - Effect has no bigint lstat, clonefile, statfs or realpath of a missing file's directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { liveOwnerValidated } from "../validatedOwner.ts";
import { BUILD_MIGRATION_HEAD } from "./databaseMigrationHead.ts";
import {
  importLegacyDatabase,
  leaveWalMode,
  V2DatabaseImportError,
} from "./initializeV2Database.ts";
import { migrationManifest } from "./Migrations.ts";
import { inspectSchema } from "./SchemaManifest.ts";
import { classifyInspectedSchema, PINNED_SCHEMA_DIGEST } from "./SchemaManifestPreflight.ts";

const COMPANIONS = ["-wal", "-journal", "-shm"] as const;
type Companion = (typeof COMPANIONS)[number];

export const SNAPSHOT_PREFIX = ".schema-guard-";
/** Beside the store: each snapshot directory an owner made, so a later owner removes only those. */
export const SNAPSHOT_RECORD = "schema-guard-snapshots.json";
export const SNAPSHOT_MARKER = "schema-guard-marker";
const SNAPSHOT_NAME = "store.sqlite";

/** The last migration before OrchestrationV2: a V1 database is an exact history through no later. */
const LEGACY_V1_HEAD =
  (migrationManifest.find(([, name]) => name === "OrchestrationV2")?.[0] ?? 1) - 1;

const UNCHANGED = "The database and the files beside it were not changed.";
const CONVERTER = "node apps/server/scripts/schema-convert.ts";

export const GuardRefusal = Schema.Literals([
  "known-upgradable",
  "partial",
  "future",
  "unknown",
  "drift",
  "empty-schema",
  "damaged",
  "aliased",
  "orphan-companion",
  "rollback-journal",
  "ambiguous-import",
  "not-v1",
  "changed",
  "insufficient-space",
  "snapshot-record",
]);
export type GuardRefusal = typeof GuardRefusal.Type;

const describeReasons = (reasons: ReadonlyArray<string>) =>
  (reasons.length <= 8
    ? reasons.join("; ")
    : `${reasons.slice(0, 8).join("; ")}; and ${reasons.length - 8} more`
  ).replace(/\.$/, "");

const offlineUpgrade = (source: string, destination: string) =>
  `To upgrade it offline: stop T3 Code; take a consistent copy with \`sqlite3 "${source}" ".backup '<copy>'"\` or \`VACUUM INTO '<copy>'\`; run \`${CONVERTER} <copy> ${destination} --copied-with sqlite-backup\` (\`--copied-with vacuum-into\` for a VACUUM INTO copy); switch to the new destination only after the converter reports it verified.`;

const HISTORY: Partial<Record<GuardRefusal, string>> = {
  partial: "stopped partway through this build's migrations",
  future: "comes from a newer T3 Code build",
  unknown: "has a migration history this build does not recognize",
  drift: "has this build's migration history, but its schema differs",
  "not-v1": "is a V2 database, not a V1 one",
  "empty-schema": "has no tables",
};

export class DatabaseGuardRefusedError extends Schema.TaggedError<DatabaseGuardRefusedError>()(
  "DatabaseGuardRefusedError",
  {
    dbPath: Schema.String,
    classification: GuardRefusal,
    variant: Schema.NullOr(Schema.String),
    reasons: Schema.Array(Schema.String),
    /** Set when `dbPath` is a V1 database this build was to import into this V2 path. */
    legacyImportInto: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const db = this.dbPath;
    const details = describeReasons(this.reasons);
    const into = this.legacyImportInto;
    if (into !== undefined && HISTORY[this.classification] !== undefined) {
      // The converter takes only a known older history; for any other it would refuse too.
      const advice = `Keep ${db} as it is: open it with the T3 Code build that wrote it, or restore a verified backup of it.`;
      const found =
        this.classification === "not-v1"
          ? `${db} is not a V1 database: it has a V2 build's migration history`
          : `the V1 database at ${db} ${HISTORY[this.classification]}`;
      return `Refused (${this.classification}): ${found}, so T3 Code will not import it. This build imports only a V1 database with an exact history through migration ${LEGACY_V1_HEAD}. ${db} and the files beside it were not changed, and no V2 database was created. ${advice} Details: ${details}.`;
    }
    if (into !== undefined && this.classification === "known-upgradable") {
      return `Refused (known-upgradable): the V1 database at ${db} has the ${this.variant} history of a V2 build, so T3 Code will not import it. ${db} and the files beside it were not changed, and no V2 database was created. ${offlineUpgrade(db, `"${into}"`)}`;
    }
    switch (this.classification) {
      case "known-upgradable":
        return `Refused (known-upgradable): the T3 Code database at ${db} has an older migration history (${this.variant}), and this build opens only its own schema. ${UNCHANGED} ${offlineUpgrade(db, "<new destination>")}`;
      case "damaged":
        return `Refused (damaged): the T3 Code database at ${db} is damaged or is not a SQLite database, so T3 Code cannot start. ${UNCHANGED} To recover, quit T3 Code, then move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. T3 Code creates a new database on the next start.`;
      case "aliased":
        return `Refused (aliased): ${details}. Aliased databases are not supported: point T3 Code at a file with one name and no symbolic link. ${UNCHANGED}`;
      case "orphan-companion":
        return `Refused (orphan-companion): the T3 Code database at ${db} is missing or empty, but ${details}. That file may hold the only copy of recent changes, so T3 Code will not start a new database over it. Move it aside or restore the database, then retry. ${UNCHANGED}`;
      case "rollback-journal":
        return `Refused (rollback-journal): ${db}-journal is not empty and may hold an unfinished transaction, so T3 Code did not open the database. ${UNCHANGED}`;
      case "ambiguous-import":
        return `Refused (ambiguous-import): ${db} is an empty file beside a V1 database (state.sqlite), so T3 Code cannot tell whether to import V1 or start fresh. Remove the empty file to import V1, then retry. ${UNCHANGED}`;
      case "changed":
        return `Refused (changed): the T3 Code database at ${db} changed while T3 Code was checking it (${details}). Another program may be using it; close that program and retry. T3 Code did not open the database.`;
      case "insufficient-space":
        return `Refused (insufficient-space): there is not enough free disk space beside ${db} to check a private copy of it (${details}). Free up that much space and retry. ${UNCHANGED}`;
      case "snapshot-record":
        return `Refused (snapshot-record): ${details}. T3 Code lists its private check folders in that file and will not change one it did not write. Move it aside and retry. ${UNCHANGED}`;
      case "empty-schema":
        return `Refused (empty-schema): ${db} is a SQLite file with no tables, which is not a new database. Move it aside to start fresh. ${UNCHANGED}`;
      case "partial":
      case "future":
      case "unknown":
      case "drift":
      case "not-v1":
        return `Refused (${this.classification}): the T3 Code database at ${db} ${HISTORY[this.classification]}, so this build will not open it. ${UNCHANGED} Details: ${details}.`;
    }
  }
}

const refuse = (
  dbPath: string,
  classification: GuardRefusal,
  reasons: ReadonlyArray<string>,
  variant: string | null = null,
  legacyImportInto?: string,
) =>
  new DatabaseGuardRefusedError({
    dbPath,
    classification,
    variant,
    reasons: [...reasons],
    ...(legacyImportInto === undefined ? {} : { legacyImportInto }),
  });

interface FileIdentity {
  readonly symlink: boolean;
  readonly regular: boolean;
  readonly nlink: bigint;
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
      a.nlink === b.nlink &&
      a.size === b.size &&
      a.mtimeNs === b.mtimeNs &&
      a.ctimeNs === b.ctimeNs;

// -shm is never copied, so its content may differ; what it is may not.
const sameKind = (a: FileIdentity | null, b: FileIdentity | null) =>
  a === null || b === null
    ? a === b
    : a.symlink === b.symlink && a.regular === b.regular && a.nlink === b.nlink;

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
          nlink: stats.nlink,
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

/** Each original that is not as it was, by name. */
const changesSince = (dbPath: string, before: Observation, after: Observation) => [
  ...(["", "-wal", "-journal"] as const).flatMap((suffix) =>
    sameIdentity(before[suffix], after[suffix]) ? [] : [`${dbPath}${suffix} changed`],
  ),
  ...(sameKind(before["-shm"], after["-shm"])
    ? []
    : [`${dbPath}-shm appeared, went or changed kind`]),
];

const recheckOf = (dbPath: string, seen: Observation) =>
  observe(dbPath).pipe(
    Effect.flatMap((now) => {
      const changes = changesSince(dbPath, seen, now);
      return changes.length === 0 ? Effect.void : Effect.fail(refuse(dbPath, "changed", changes));
    }),
  );

const FILES = ["", ...COMPANIONS] as const;

/** Observes the originals, refusing any the guard cannot vouch for by its own name alone. */
const observeOriginals = Effect.fn("DatabaseGuard.observeOriginals")(function* (dbPath: string) {
  const seen = yield* observe(dbPath);
  const aliased = FILES.flatMap((suffix) => {
    const file = seen[suffix];
    if (file?.symlink) return [`${dbPath}${suffix} is a symbolic link`];
    // A second name for the inode can carry its own WAL; a write through either loses the other's.
    if (file !== null && file.regular && file.nlink > 1n) {
      return [`${dbPath}${suffix} has ${file.nlink} hard links`];
    }
    return [];
  });
  if (aliased.length > 0) return yield* refuse(dbPath, "aliased", aliased);
  const irregular = FILES.filter((suffix) => seen[suffix] !== null && !seen[suffix]?.regular);
  if (irregular.length > 0) {
    return yield* refuse(
      dbPath,
      "unknown",
      irregular.map((suffix) => `${dbPath}${suffix} is not a regular file`),
    );
  }
  return seen;
});

/** What must hold before an original's main file and WAL are copied. */
const requireCopyable = (dbPath: string, seen: Observation) => {
  if (isEmpty(seen[""])) {
    const filled = COMPANIONS.filter((suffix) => !isEmpty(seen[suffix]));
    if (filled.length > 0) {
      return Effect.fail(
        refuse(
          dbPath,
          "orphan-companion",
          filled.map((suffix) => `${dbPath}${suffix} is not empty`),
        ),
      );
    }
  }
  return isEmpty(seen["-journal"])
    ? Effect.void
    : Effect.fail(refuse(dbPath, "rollback-journal", [`${dbPath}-journal is not empty`]));
};

export type GuardedKind = "fresh" | "import-v1" | "current";

/** The store a V1 import linked into place. */
interface Published {
  readonly dev: bigint;
  readonly ino: bigint | undefined;
}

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
  /** Benchmarks force a clone or a full copy; the default clones, and copies in full when it cannot. */
  readonly copyMode?: CopyMode;
  /** For tests: stands in for the full copy, to simulate a full disk. */
  readonly copyFile?: (source: string, destination: string, mode: number) => Promise<void>;
  /** For tests: stands in for the free-space reading before a full copy. */
  readonly freeBytes?: (directory: string) => Promise<bigint>;
  /** For tests: runs once the snapshot exists, before it is read. */
  readonly afterSnapshot?: (snapshotDirectory: string) => Effect.Effect<void>;
  /** For tests: runs once the snapshot was read, pass or refusal, before it is removed. */
  readonly afterRead?: (snapshotDirectory: string) => Effect.Effect<void>;
  /** For tests: runs at a server start once the check passed, before `prepareOpen`. */
  readonly afterCheck?: Effect.Effect<void>;
  /** For tests: runs after a V1 import links the store, before the guard checks it. */
  readonly afterPublish?: Effect.Effect<void, DatabaseGuardRefusedError>;
}

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

/** A clone shares the original's blocks; anything else counts as failed and is removed. */
const cloneFile = async (platform: string, source: string, destination: string, size: bigint) => {
  try {
    if (platform === "darwin") await execFile("/bin/cp", ["-c", source, destination]);
    else await NodeFSP.copyFile(source, destination, NodeFS.constants.COPYFILE_FICLONE_FORCE);
    if ((await NodeFSP.lstat(destination, { bigint: true })).size === size) return true;
  } catch {}
  await NodeFSP.rm(destination, { force: true }).catch(() => undefined);
  return false;
};

const readFreeBytes = async (directory: string) => {
  const stats = await NodeFSP.statfs(directory, { bigint: true });
  return stats.bavail * stats.bsize;
};

/** Copies an original's main file and WAL to `destination`, never opening them with SQLite. */
const copyOriginals = Effect.fn("DatabaseGuard.copyOriginals")(function* (
  dbPath: string,
  seen: Observation,
  destination: string,
  options: GuardOptions,
) {
  const platform = yield* HostProcess.Platform;
  const files = [
    { source: dbPath, target: destination, size: seen[""]?.size ?? 0n },
    ...(seen["-wal"] === null
      ? []
      : [{ source: `${dbPath}-wal`, target: `${destination}-wal`, size: seen["-wal"].size }]),
  ];
  const needed = files.reduce((sum, file) => sum + file.size, 0n);
  const directory = (yield* Path.Path).dirname(destination);
  const requireSpace = Effect.gen(function* () {
    const free = yield* Effect.tryPromise({
      try: () => (options.freeBytes ?? readFreeBytes)(directory),
      catch: (cause) =>
        refuse(dbPath, "unknown", [
          `free space beside ${dbPath} could not be read (${errorCode(cause)})`,
        ]),
    });
    if (free < needed) {
      return yield* refuse(dbPath, "insufficient-space", [
        `a private copy needs ${needed} bytes and ${free} bytes are free`,
      ]);
    }
  });
  let spaceChecked = false;
  const mode = options.copyMode ?? "clone-or-copy";
  if (mode !== "copy" && options.copyFile === undefined) {
    // `/bin/cp -c` copies in full where the filesystem cannot clone, so it needs the same room.
    if (platform === "darwin") yield* requireSpace;
    spaceChecked = platform === "darwin";
    const cloned = yield* Effect.promise(async () => {
      for (const file of files) {
        if (!(await cloneFile(platform, file.source, file.target, file.size))) return false;
      }
      return true;
    });
    if (cloned) return;
    if (mode === "clone")
      return yield* refuse(dbPath, "unknown", [`${dbPath} could not be cloned`]);
  }
  if (!spaceChecked) yield* requireSpace;
  for (const file of files) {
    yield* Effect.tryPromise({
      try: () => (options.copyFile ?? NodeFSP.copyFile)(file.source, file.target, 0),
      catch: (cause) =>
        errorCode(cause) === "ENOSPC" || errorCode(cause) === "EDQUOT"
          ? refuse(dbPath, "insufficient-space", [
              `copying ${file.source} failed (${errorCode(cause)})`,
            ])
          : refuse(dbPath, "unknown", [`${file.source} could not be copied (${errorCode(cause)})`]),
    });
  }
});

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

/**
 * Reads a file this process alone knows, never an original: even a read-only open writes `-shm`.
 * Exclusive locking keeps a WAL's index in this connection's memory, so the read makes no `-shm`
 * and no `-journal` beside the copy; that needs a writable open, and nothing is written.
 */
const classifyPrivateFile = Effect.fn("DatabaseGuard.classifyPrivateFile")(function* (
  dbPath: string,
  file: string,
  legacyImportInto?: string,
) {
  const observed = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA locking_mode = EXCLUSIVE`;
    return yield* sql.withTransaction(inspectSchema());
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: file })),
    Effect.catchIf(SqlError.isSqlError, (error) =>
      Effect.fail(
        isDamagedDatabase(error)
          ? refuse(dbPath, "damaged", [error.message], null, legacyImportInto)
          : refuse(
              dbPath,
              "unknown",
              [`its schema could not be read: ${error.message}`],
              null,
              legacyImportInto,
            ),
      ),
    ),
  );
  return { preflight: classifyInspectedSchema(observed), head: observed.ledger.at(-1)?.id };
});

// Pinned to this build's SchemaManifest.json: a later migration must update the manifest and this
// rule together, or every store it writes is refused on the next start.
/** Passes only an exact `current`; names everything else as a refusal class. */
const requireCurrent = Effect.fn("DatabaseGuard.requireCurrent")(function* (
  dbPath: string,
  file: string,
  legacyImportInto?: string,
) {
  const { preflight } = yield* classifyPrivateFile(dbPath, file, legacyImportInto);
  const { classification, differences, reasons, variant } = preflight;
  if (classification === "current") return;
  if (classification === "fresh") {
    return yield* refuse(
      dbPath,
      "empty-schema",
      ["no ledger and no schema objects"],
      null,
      legacyImportInto,
    );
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
  return yield* refuse(dbPath, refusal, reasons, variant, legacyImportInto);
});

/** Passes only a V1 history: an exact prefix of this build's migrations from before V2. */
const requireEligibleV1 = Effect.fn("DatabaseGuard.requireEligibleV1")(function* (
  legacyPath: string,
  file: string,
  destination: string,
) {
  const { preflight, head } = yield* classifyPrivateFile(legacyPath, file, destination);
  const { classification, reasons, variant } = preflight;
  if (classification === "partial" && head !== undefined && head <= LEGACY_V1_HEAD) return;
  const refusal: GuardRefusal =
    classification === "current" || classification === "partial"
      ? "not-v1"
      : classification === "fresh"
        ? "empty-schema"
        : classification === "untrusted-copy"
          ? "unknown"
          : classification;
  return yield* refuse(legacyPath, refusal, reasons, variant, destination);
});

interface RecordedSnapshot {
  readonly name: string;
  readonly dev: string;
  readonly ino: string;
  /** Random, also written inside the directory: an inode the filesystem reuses does not match. */
  readonly marker: string;
}

const isRecordedSnapshot = (entry: unknown): entry is RecordedSnapshot =>
  Predicate.isObject(entry) &&
  typeof entry.name === "string" &&
  NodePath.basename(entry.name) === entry.name &&
  entry.name.startsWith(SNAPSHOT_PREFIX) &&
  typeof entry.dev === "string" &&
  typeof entry.ino === "string" &&
  typeof entry.marker === "string" &&
  entry.marker.length > 0;

type SnapshotRecord =
  | { readonly entries: ReadonlyArray<RecordedSnapshot> }
  | { readonly unrecognized: string };

/** The record's entries, or why this build will not change it: only a file it wrote qualifies. */
const readSnapshotRecord = (recordPath: string, uid: number | undefined): SnapshotRecord => {
  let fd: number;
  try {
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = NodeFS.constants;
    fd = NodeFS.openSync(recordPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (cause) {
    return errorCode(cause) === "ENOENT"
      ? { entries: [] }
      : { unrecognized: `${recordPath} could not be opened as a file (${errorCode(cause)})` };
  }
  try {
    const stats = NodeFS.fstatSync(fd, { bigint: true });
    // Windows has no O_NOFOLLOW: the name itself must be the file that was opened.
    const named = NodeFS.lstatSync(recordPath, { bigint: true, throwIfNoEntry: false });
    if (!stats.isFile() || !named?.isFile() || named.dev !== stats.dev || named.ino !== stats.ino) {
      return { unrecognized: `${recordPath} is not a regular file` };
    }
    if (stats.nlink !== 1n) return { unrecognized: `${recordPath} has ${stats.nlink} hard links` };
    if (uid !== undefined && stats.uid !== BigInt(uid)) {
      return { unrecognized: `${recordPath} belongs to another user` };
    }
    let entries: unknown;
    try {
      entries = JSON.parse(NodeFS.readFileSync(fd, "utf8"));
    } catch {
      return { unrecognized: `${recordPath} is not JSON` };
    }
    return Array.isArray(entries) && entries.every(isRecordedSnapshot)
      ? { entries }
      : { unrecognized: `${recordPath} is not a snapshot record this build wrote` };
  } finally {
    NodeFS.closeSync(fd);
  }
};

/** Call only right after `readSnapshotRecord` accepted the record. */
const writeSnapshotRecord = (recordPath: string, entries: ReadonlyArray<RecordedSnapshot>) => {
  if (entries.length === 0) return NodeFS.rmSync(recordPath, { force: true });
  // A new file renamed over the record, so a link at that name is replaced, never written through.
  const temporary = `${recordPath}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    NodeFS.writeFileSync(temporary, JSON.stringify(entries), { flag: "wx", mode: 0o600 });
    NodeFS.renameSync(temporary, recordPath);
  } catch (cause) {
    NodeFS.rmSync(temporary, { force: true });
    throw cause;
  }
};

const changeSnapshotRecord = (
  recordPath: string,
  uid: number | undefined,
  change: (entries: ReadonlyArray<RecordedSnapshot>) => ReadonlyArray<RecordedSnapshot>,
) => {
  const record = readSnapshotRecord(recordPath, uid);
  if ("entries" in record) writeSnapshotRecord(recordPath, change(record.entries));
};

const markerOf = (snapshotDirectory: string) => {
  const marker = NodePath.join(snapshotDirectory, SNAPSHOT_MARKER);
  return NodeFS.lstatSync(marker, { throwIfNoEntry: false })?.isFile()
    ? NodeFS.readFileSync(marker, "utf8")
    : undefined;
};

interface SnapshotDirectory {
  readonly path: string;
  readonly dev: string;
  readonly ino: string;
  readonly marker: string;
}

// The files a snapshot or a V1 import puts in its directory, besides the marker. A V1 import's
// VACUUM child spills to etilqs_<hex>; one a crash orphaned finishes its VACUUM and exits, and on
// Windows its open files cannot be removed until then, so that removal fails and is retried.
const SNAPSHOT_FILE = /^((store|source|snapshot)\.sqlite(-wal|-shm|-journal)?|etilqs_[0-9a-f]+)$/;

/** Removes one file of a snapshot directory; a seam, so tests can make a file busy. */
export const SnapshotFileRemoval = Context.Reference<(path: string) => void>(
  "t3/persistence/DatabaseGuard/SnapshotFileRemoval",
  { defaultValue: () => (path) => NodeFS.rmSync(path, { force: true }) },
);

interface Host {
  readonly uid: number | undefined;
  readonly platform: string;
  readonly remove: (path: string) => void;
}

/**
 * Removes a snapshot directory only while it is still the very one made (its marker, not a link,
 * and on POSIX 0700 and owned by this user) and holds only the guard's own files. Anything else
 * stays.
 */
const removeSnapshotDirectory = (
  made: SnapshotDirectory,
  host: Host,
): "removed" | "gone" | "not-ours" | "unexpected-entries" => {
  const stats = NodeFS.lstatSync(made.path, { bigint: true, throwIfNoEntry: false });
  if (stats === undefined) return "gone";
  if (
    !stats.isDirectory() ||
    String(stats.dev) !== made.dev ||
    String(stats.ino) !== made.ino ||
    // Windows reports no POSIX mode or owner.
    (host.platform !== "win32" && (stats.mode & 0o777n) !== 0o700n) ||
    (host.uid !== undefined && stats.uid !== BigInt(host.uid)) ||
    markerOf(made.path) !== made.marker
  ) {
    return "not-ours";
  }
  const entries = NodeFS.readdirSync(made.path).filter((entry) => entry !== SNAPSHOT_MARKER);
  if (
    entries.some(
      (entry) =>
        !SNAPSHOT_FILE.test(entry) || !NodeFS.lstatSync(NodePath.join(made.path, entry)).isFile(),
    )
  ) {
    return "unexpected-entries";
  }
  // The marker goes last, so a failure partway leaves a directory a later owner can still prove.
  for (const entry of [...entries, SNAPSHOT_MARKER]) host.remove(NodePath.join(made.path, entry));
  NodeFS.rmdirSync(made.path);
  return "removed";
};

const tryRemoveSnapshotDirectory = (made: SnapshotDirectory, host: Host) => {
  try {
    return removeSnapshotDirectory(made, host);
  } catch {
    return "failed" as const;
  }
};

// Only a directory no longer there leaves the record; one kept stays listed, so it is never lost.
const isGone = (removal: ReturnType<typeof tryRemoveSnapshotDirectory>) =>
  removal === "removed" || removal === "gone";

const keptSnapshot = (path: string) =>
  Effect.logWarning(`Kept ${path}: it holds files T3 Code did not put there. Remove it by hand.`);

/** Removes what it can of the recorded directories and rewrites the record; returns those kept. */
const removeRecordedSnapshots = (
  directory: string,
  recordPath: string,
  entries: ReadonlyArray<RecordedSnapshot>,
  host: Host,
) => {
  const kept: Array<string> = [];
  const remaining = entries.filter((entry) => {
    const path = NodePath.join(directory, entry.name);
    const removal = tryRemoveSnapshotDirectory({ ...entry, path }, host);
    if (removal === "unexpected-entries") kept.push(path);
    return !isGone(removal);
  });
  try {
    writeSnapshotRecord(recordPath, remaining);
  } catch {
    // The next owner tries again.
  }
  return kept;
};

/**
 * A killed run leaves its snapshot, or a V1 import's work directory with the published store's
 * second name. Only directories in the record are removed; see `removeSnapshotDirectory`. Runs
 * under ownership, so no other guard is using one, and before the store is observed.
 */
const removeAbandonedSnapshots = Effect.fn("DatabaseGuard.removeAbandonedSnapshots")(function* (
  directory: string,
  dbPath: string,
) {
  const host = {
    uid: yield* HostProcess.UserId,
    platform: yield* HostProcess.Platform,
    remove: yield* SnapshotFileRemoval,
  };
  const recordPath = NodePath.join(directory, SNAPSHOT_RECORD);
  const record = readSnapshotRecord(recordPath, host.uid);
  if ("unrecognized" in record) {
    return yield* refuse(dbPath, "snapshot-record", [record.unrecognized]);
  }
  const kept = removeRecordedSnapshots(directory, recordPath, record.entries, host);
  yield* Effect.forEach(kept, keptSnapshot, { discard: true });
});

/** A private 0700 directory beside the store; an owner records it so a later start can remove it. */
const withSnapshotDirectory = Effect.fn("DatabaseGuard.withSnapshotDirectory")(function* <A, E, R>(
  directory: string,
  record: boolean,
  use: (snapshotDirectory: string) => Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const host = {
    uid: yield* HostProcess.UserId,
    platform: yield* HostProcess.Platform,
    remove: yield* SnapshotFileRemoval,
  };
  const recordPath = NodePath.join(directory, SNAPSHOT_RECORD);
  const updateRecord = (
    change: (entries: ReadonlyArray<RecordedSnapshot>) => ReadonlyArray<RecordedSnapshot>,
  ) =>
    record
      ? Effect.sync(() => {
          try {
            changeSnapshotRecord(recordPath, host.uid, change);
          } catch {
            // Unrecorded, a snapshot a crash leaves stays until removed by hand.
          }
        })
      : Effect.void;
  return yield* Effect.acquireUseRelease(
    fs.makeTempDirectory({ directory, prefix: SNAPSHOT_PREFIX }).pipe(
      Effect.flatMap((path) => {
        let created = false;
        return Effect.try({
          try: (): SnapshotDirectory => {
            const marker = NodeCrypto.randomBytes(16).toString("hex");
            NodeFS.writeFileSync(NodePath.join(path, SNAPSHOT_MARKER), marker, {
              flag: "wx",
              mode: 0o600,
            });
            created = true;
            const { dev, ino } = NodeFS.lstatSync(path, { bigint: true });
            return { path, dev: String(dev), ino: String(ino), marker };
          },
          catch: (cause) =>
            PlatformError.systemError({
              _tag: "Unknown",
              module: "DatabaseGuard",
              method: "withSnapshotDirectory",
              pathOrDescriptor: path,
              cause,
            }),
        }).pipe(
          // Nothing but its own marker can be in it yet; a marker it did not write stays.
          Effect.tapError(() =>
            Effect.sync(() => {
              try {
                if (created) NodeFS.rmSync(NodePath.join(path, SNAPSHOT_MARKER), { force: true });
                NodeFS.rmdirSync(path);
              } catch {
                // Left for removal by hand.
              }
            }),
          ),
        );
      }),
      Effect.tap(({ path, dev, ino, marker }) =>
        updateRecord((entries) => [
          ...entries,
          { name: NodePath.basename(path), dev, ino, marker },
        ]),
      ),
    ),
    (made) => use(made.path),
    (made) =>
      Effect.gen(function* () {
        const removal = tryRemoveSnapshotDirectory(made, host);
        if (removal === "unexpected-entries") yield* keptSnapshot(made.path);
        if (!isGone(removal)) return;
        yield* updateRecord((entries) =>
          entries.filter((entry) => entry.name !== NodePath.basename(made.path)),
        );
      }),
  );
});

/** Copies an original privately into a snapshot directory, then hands its path to `use`. */
const withPrivateCopy = <A, E, R>(
  directory: string,
  dbPath: string,
  seen: Observation,
  options: GuardOptions & { readonly owned: boolean },
  use: (snapshot: string) => Effect.Effect<A, E, R>,
) =>
  withSnapshotDirectory(directory, options.owned, (snapshotDirectory) =>
    Effect.gen(function* () {
      const snapshot = (yield* Path.Path).join(snapshotDirectory, SNAPSHOT_NAME);
      yield* copyOriginals(dbPath, seen, snapshot, options);
      // A copy keeps a read-only original's mode, and the read needs a writable open.
      yield* Effect.try({
        try: () => {
          for (const file of [snapshot, `${snapshot}-wal`]) {
            if (NodeFS.existsSync(file)) NodeFS.chmodSync(file, 0o600);
          }
        },
        catch: (cause) =>
          refuse(dbPath, "unknown", [
            `the private copy of ${dbPath} could not be made writable (${errorCode(cause)})`,
          ]),
      });
      yield* options.afterSnapshot?.(snapshotDirectory) ?? Effect.void;
      // What was copied must be what the originals still are.
      yield* recheckOf(dbPath, seen);
      yield* Effect.try({
        try: () => leaveWalMode(snapshot),
        catch: (cause) =>
          refuse(dbPath, "unknown", [
            `the private copy of ${dbPath} could not be read (${errorCode(cause)})`,
          ]),
      });
      return yield* use(snapshot).pipe(
        Effect.ensuring(options.afterRead?.(snapshotDirectory) ?? Effect.void),
      );
    }),
  );

/** The V1 database due for import, and how to copy it privately for the import itself. */
export interface LegacySource {
  readonly path: string;
  readonly copyInto: (destination: string) => Effect.Effect<void, DatabaseGuardRefusedError>;
}

interface GuardedStore {
  readonly dbPath: string;
  readonly kind: GuardedKind;
  readonly snapshot: string | null;
  readonly recheck: Effect.Effect<void, DatabaseGuardRefusedError>;
  readonly legacy: LegacySource | null;
}

/** The guard itself, for a caller that holds ownership or, like the update preflight, only reads. */
const guardStore = Effect.fn("DatabaseGuard.guardStore")(function* <A, E, R>(
  configuredPath: string,
  use: (input: GuardedStore) => Effect.Effect<A, E, R>,
  options: GuardOptions & { readonly owned: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const directory = yield* fs.realPath(path.dirname(path.resolve(configuredPath)));
  const dbPath = path.join(directory, path.basename(configuredPath));
  const seen = yield* observeOriginals(dbPath);
  const recheck = recheckOf(dbPath, seen);

  if (isEmpty(seen[""])) {
    yield* requireCopyable(dbPath, seen);
    const legacyPath = path.join(directory, "state.sqlite");
    const legacyMain = legacyPath === dbPath ? null : yield* lstat(legacyPath, legacyPath);
    if (legacyMain === null) {
      return yield* use({ dbPath, kind: "fresh", snapshot: null, recheck, legacy: null });
    }
    if (seen[""] !== null) {
      return yield* refuse(dbPath, "ambiguous-import", [`${dbPath} is empty beside ${legacyPath}`]);
    }
    const legacySeen = yield* observeOriginals(legacyPath);
    yield* requireCopyable(legacyPath, legacySeen);
    yield* withPrivateCopy(directory, legacyPath, legacySeen, options, (snapshot) =>
      requireEligibleV1(legacyPath, snapshot, dbPath),
    );
    const legacyRecheck = recheckOf(legacyPath, legacySeen);
    const legacy: LegacySource = {
      path: legacyPath,
      copyInto: (destination) =>
        copyOriginals(legacyPath, legacySeen, destination, options).pipe(
          Effect.andThen(legacyRecheck),
          Effect.provide(services),
        ),
    };
    return yield* use({
      dbPath,
      kind: "import-v1",
      snapshot: null,
      recheck: recheck.pipe(Effect.andThen(legacyRecheck), Effect.provide(services)),
      legacy,
    });
  }

  yield* requireCopyable(dbPath, seen);
  return yield* withPrivateCopy(directory, dbPath, seen, options, (snapshot) =>
    requireCurrent(dbPath, snapshot).pipe(
      Effect.andThen(use({ dbPath, kind: "current", snapshot, recheck, legacy: null })),
    ),
  );
});

// Exclusion is the ownership lock on server-owner.sqlite, not a lock on the store: it keeps out
// cooperating T3 processes only. A process that ignores it (an older binary, a manual sqlite3)
// can still change the files; the identity re-check before the open narrows that window only.
/**
 * Checks the store under the ownership the caller holds. When it is current, `use` gets a private
 * snapshot of it (main file and WAL, copied byte for byte), which is removed afterwards on every
 * path; for a fresh store or a V1 import it gets null. The originals are never opened with SQLite.
 */
export const withGuardedSnapshot = Effect.fn("DatabaseGuard.withGuardedSnapshot")(function* <
  A,
  E,
  R,
>(
  configuredPath: string,
  _ownership: ServerOwnership.HeldOwnership,
  use: (input: GuardedStore) => Effect.Effect<A, E, R>,
  options: GuardOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.realPath(path.dirname(path.resolve(configuredPath)));
  yield* removeAbandonedSnapshots(directory, path.join(directory, path.basename(configuredPath)));
  return yield* guardStore(configuredPath, use, { ...options, owned: true });
});

const isGuardRefusal = Schema.is(DatabaseGuardRefusedError);

/**
 * The guard's answer for a store another process may own, as the update preflight needs it: the
 * same rules on a private snapshot, retried while the owner's writes keep changing the files.
 */
export const checkStoreWithoutOwnership = (configuredPath: string, options: GuardOptions = {}) =>
  // Unowned, so it records nothing: a snapshot a crash leaves here stays until removed by hand.
  guardStore(configuredPath, ({ kind }) => Effect.succeed(kind), { ...options, owned: false }).pipe(
    // The owner's writes change the files; spaced retries, under 4 s in all, let a burst pass.
    Effect.retry({
      times: 4,
      schedule: Schedule.exponential("250 millis"),
      while: (error) => isGuardRefusal(error) && error.classification === "changed",
    }),
    Effect.withSpan("DatabaseGuard.checkStoreWithoutOwnership"),
  );

/** The guard for an open by the process that holds `ownership`; see `GuardedDatabase`. */
export const guardDatabase = Effect.fn("DatabaseGuard.guardDatabase")(function* (
  configuredPath: string,
  ownership: ServerOwnership.HeldOwnership,
  options: GuardOptions = {},
) {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | Digest.Digest>();
  const { dbPath, kind, recheck, legacy } = yield* withGuardedSnapshot(
    configuredPath,
    ownership,
    (checked) => Effect.succeed(checked),
    options,
  );

  // The import runs once; a later prepareOpen checks only that the published store is unchanged.
  let imported: Published | undefined;
  const importV1 = Effect.gen(function* () {
    if (imported !== undefined) return yield* confirmPublished(imported);
    yield* recheck;
    if (legacy === null) return;
    // A recorded directory, so a crash after the publish leaves nothing the next owner keeps.
    const published = yield* withSnapshotDirectory(
      NodePath.dirname(dbPath),
      true,
      (workDirectory) =>
        importLegacyDatabase(
          dbPath,
          legacy,
          // Last before the link: the store's name and V1 must still be as the guard saw them.
          (file) => requireCurrent(legacy.path, file, dbPath).pipe(Effect.andThen(recheck)),
          workDirectory,
        ),
    ).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(
            new V2DatabaseImportError({ sourcePath: legacy.path, destinationPath: dbPath, cause }),
          ),
      }),
    );
    yield* (options.afterPublish ?? Effect.void).pipe(
      Effect.andThen(confirmPublished(published)),
      Effect.tapError(() => withdraw(published)),
    );
    imported = published;
  });

  // Withdraws the import only while the store's name is still the inode the guard linked.
  const withdraw = (published: Published) =>
    Effect.sync(() => {
      try {
        const at = NodeFS.lstatSync(dbPath, { bigint: true, throwIfNoEntry: false });
        if (at?.isFile() && at.dev === published.dev && at.ino === published.ino) {
          NodeFS.rmSync(dbPath);
        }
      } catch {
        // The store stays, and the refusal still stands.
      }
    });
  // The store is the published file, with nothing beside it, and only that may be opened.
  const confirmPublished = Effect.fn("DatabaseGuard.confirmPublished")(function* (
    published: Published,
  ) {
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
    if (changes.length > 0) {
      yield* withdraw(published);
      return yield* refuse(dbPath, "changed", changes);
    }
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
            manifestDigest: PINNED_SCHEMA_DIGEST,
            migrationHead: BUILD_MIGRATION_HEAD,
          }),
    ),
    Effect.ignore({ log: true }),
  );

  return GuardedDatabase.of({ dbPath, kind, prepareOpen, recordOpened });
});

/** For tests: the guard options of a server start that runs through the CLI. */
export const StartGuardOptions = Context.Reference<GuardOptions>(
  "t3/persistence/DatabaseGuard/StartGuardOptions",
  { defaultValue: () => ({}) },
);

/** Runs once a server start has passed ownership and every step of the guard, and claimed both. */
export const OnStartPassed = Context.Reference<Effect.Effect<void>>(
  "t3/persistence/DatabaseGuard/OnStartPassed",
  { defaultValue: () => Effect.void },
);

/**
 * The server's start: ownership first, then the guard under it, the V1 import and the last check,
 * then `open`, before the claim. Ownership, and what `open` acquires, stay with the caller's scope.
 */
export const acquireOwnershipGuardAndOpen = Effect.fn("DatabaseGuard.acquireOwnershipGuardAndOpen")(
  function* <A, E, R>(
    config: { readonly dbPath: string; readonly serverRuntimeStatePath: string },
    options: GuardOptions | undefined,
    // The last check must sit before any write, so `open` runs `prepareOpen` right before it opens.
    open: (guarded: GuardedDatabase["Service"]) => Effect.Effect<A, E, R>,
  ) {
    const guardOptions = options ?? (yield* StartGuardOptions);
    // Claimed once nothing can refuse: a refused start leaves no owner-id lock and no runtime change.
    const { claim, ...ownership } = yield* ServerOwnership.lockServerOwnership(
      config.serverRuntimeStatePath,
    );
    const guarded = yield* guardDatabase(config.dbPath, ownership, guardOptions);
    yield* guardOptions.afterCheck ?? Effect.void;
    const opened = yield* open(guarded);
    yield* claim;
    yield* yield* OnStartPassed;
    return { ownership, guarded, opened };
  },
);

/** The start without the open, for callers that open the store later. */
export const acquireOwnershipAndGuard = (
  config: { readonly dbPath: string; readonly serverRuntimeStatePath: string },
  options?: GuardOptions,
) => acquireOwnershipGuardAndOpen(config, options, (guarded) => guarded.prepareOpen);

/** For a CLI command that changes state locally, under the ownership it already holds. */
export const layerCurrentOwnership = Layer.effect(
  GuardedDatabase,
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    return yield* guardDatabase(dbPath, yield* ServerOwnership.CurrentOwnership);
  }),
);

/**
 * Whether the live owner of the state directory recorded checking and opening this very file
 * against this build's schema. Ownership alone is not enough: a server holds it before its guard
 * finishes, and a record outlives a crashed owner.
 */
export const ownerValidatedDatabase = Effect.fn("DatabaseGuard.ownerValidatedDatabase")(
  function* (configuredPath: string, serverRuntimeStatePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.realPath(path.dirname(path.resolve(configuredPath)));
    return liveOwnerValidated(
      serverRuntimeStatePath,
      path.join(directory, path.basename(configuredPath)),
      { manifestDigest: PINNED_SCHEMA_DIGEST, migrationHead: BUILD_MIGRATION_HEAD },
    );
  },
  Effect.orElseSucceed(() => false),
);

/**
 * For commands that only read the store, such as doctor and `feedback list`. A store its live
 * owner validated is read in place; otherwise `lock` takes ownership and `read` gets the guard's
 * private snapshot, or null when there is no store to read.
 */
export const readGuardedStore = Effect.fn("DatabaseGuard.readGuardedStore")(function* <
  A,
  E,
  R,
  E2,
  R2,
>(
  paths: { readonly dbPath: string; readonly serverRuntimeStatePath: string },
  lock: Effect.Effect<ServerOwnership.HeldOwnership, E2, R2>,
  read: (file: string | null) => Effect.Effect<A, E, R>,
) {
  if (yield* ownerValidatedDatabase(paths.dbPath, paths.serverRuntimeStatePath)) {
    return yield* read(paths.dbPath);
  }
  const ownership = yield* lock;
  return yield* withGuardedSnapshot(paths.dbPath, ownership, ({ snapshot }) => read(snapshot));
}, Effect.scoped);

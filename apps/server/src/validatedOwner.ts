// @effect-diagnostics nodeBuiltinImport:off - Shared with the standalone service launcher, which has no Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

/**
 * Each server also holds a lock named by its owner id, so a reader can tell that the owner a
 * runtime record names is the live one: the OS drops the lock with the process, and a reused PID
 * never holds it.
 */
export const ownerLockPath = (stateDir: string, ownerId: string) =>
  NodePath.join(stateDir, `server-owner.${ownerId}.sqlite`);

/** An owner-id lock file or the rollback journal SQLite keeps beside it; group 1 is the lock. */
export const OWNER_LOCK_FILE =
  /^(server-owner\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.sqlite)(-journal)?$/;

const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

/** Whether a process holds the exclusive lock on `lockPath`. Read-only, so it never creates the file. */
export const isLockHeld = (lockPath: string): boolean => {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(lockPath, { readOnly: true, timeout: 0 });
    db.prepare("SELECT 1 FROM sqlite_schema").get();
    return false;
  } catch (cause) {
    return isSqliteBusy(cause);
  } finally {
    db?.close();
  }
};

/** The schema a server checked its store against; a reader opens the store only on its own. */
export interface ValidatedBuild {
  readonly manifestDigest: string;
  readonly migrationHead: number;
}

const field = (record: unknown, key: string): unknown =>
  typeof record === "object" && record !== null && key in record
    ? (record as Record<string, unknown>)[key]
    : undefined;

/**
 * Whether the live owner of the state directory recorded checking this very file (`realDbPath`, in
 * its directory's real location) and opening it. With `build`, only a record made against that
 * schema counts. Anything unreadable or unexpected counts as not validated.
 */
export function liveOwnerValidated(
  serverRuntimeStatePath: string,
  realDbPath: string,
  build?: ValidatedBuild,
): boolean {
  let state: unknown;
  try {
    state = JSON.parse(NodeFS.readFileSync(serverRuntimeStatePath, "utf8"));
  } catch {
    return false;
  }
  const ownerId = field(state, "ownerId");
  const record = field(state, "validatedDatabase");
  if (typeof ownerId !== "string" || !OWNER_LOCK_FILE.test(`server-owner.${ownerId}.sqlite`)) {
    return false;
  }
  if (
    field(record, "path") !== realDbPath ||
    (build !== undefined &&
      (field(record, "manifestDigest") !== build.manifestDigest ||
        field(record, "migrationHead") !== build.migrationHead))
  ) {
    return false;
  }
  if (!isLockHeld(ownerLockPath(NodePath.dirname(serverRuntimeStatePath), ownerId))) return false;
  let stats: NodeFS.BigIntStats;
  try {
    stats = NodeFS.lstatSync(realDbPath, { bigint: true });
  } catch {
    return false;
  }
  return (
    stats.isFile() &&
    stats.nlink === 1n &&
    field(record, "dev") === String(stats.dev) &&
    field(record, "ino") === String(stats.ino)
  );
}

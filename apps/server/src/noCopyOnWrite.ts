// @effect-diagnostics nodeBuiltinImport:off
// The service launcher shares this and runs without an Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

const BTRFS_SUPER_MAGIC = 0x9123683e;

// oxlint-disable-next-line t3code/no-global-process-runtime -- Shared with the standalone launcher.
const hostPlatform = () => process.platform;

/** "unknown" when statfs fails: the filesystem could still be Btrfs. */
async function filesystemOf(
  target: string,
  platform: string,
): Promise<"btrfs" | "other" | "unknown"> {
  if (platform !== "linux") return "other";
  const stats = await NodeFSP.statfs(target).catch(() => undefined);
  if (stats === undefined) return "unknown";
  return stats.type === BTRFS_SUPER_MAGIC ? "btrfs" : "other";
}

async function onBtrfs(target: string): Promise<boolean> {
  return (await filesystemOf(target, hostPlatform())) === "btrfs";
}

const run = (command: string, args: ReadonlyArray<string>) =>
  new Promise<string | undefined>((resolve) => {
    NodeChildProcess.execFile(command, args, (error, stdout) =>
      resolve(error === null ? stdout : undefined),
    );
  });

/**
 * SQLite rewrites pages in place, which fragments copy-on-write files on btrfs. Files created
 * in a No_COW directory inherit the flag, as systemd-journald does for its journals. Node has no
 * ioctl, so this runs chattr. Btrfs refuses reflinks between No_COW and copy-on-write files.
 */
export async function markNoCopyOnWrite(directory: string): Promise<void> {
  if (await onBtrfs(directory)) await run("chattr", ["+C", directory]);
}

export type NoCopyOnWriteFlag = "set" | "unset" | "unknown";

/**
 * A directory's No_COW flag: "unset" off Btrfs, "unknown" when statfs or lsattr fails or lsattr
 * prints another form.
 */
export async function readNoCopyOnWrite(
  directory: string,
  platform = hostPlatform(),
): Promise<NoCopyOnWriteFlag> {
  const filesystem = await filesystemOf(directory, platform);
  if (filesystem !== "btrfs") return filesystem === "other" ? "unset" : "unknown";
  const flags = (await run("lsattr", ["-d", directory]))?.trimStart().split(/\s/, 1)[0];
  if (flags === undefined || !/^[-A-Za-z]+$/.test(flags)) return "unknown";
  return flags.includes("C") ? "set" : "unset";
}

/** Sets or clears the flag, returning whether chattr succeeded. Runs nothing unless on Btrfs. */
export async function changeNoCopyOnWrite(
  directory: string,
  on: boolean,
  platform = hostPlatform(),
): Promise<boolean> {
  if ((await filesystemOf(directory, platform)) !== "btrfs") return false;
  return (await run("chattr", [on ? "+C" : "-C", directory])) !== undefined;
}

export async function isNoCopyOnWrite(file: string): Promise<boolean> {
  if (!(await onBtrfs(file))) return false;
  // lsattr skips symlinks; its first field is the flag string, e.g. "---------------C------".
  const output = await run("lsattr", ["-d", await NodeFSP.realpath(file).catch(() => file)]);
  return output?.trimStart().split(/\s/, 1)[0]?.includes("C") ?? false;
}

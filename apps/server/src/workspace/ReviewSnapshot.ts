// @effect-diagnostics nodeBuiltinImport:off -- Validate the local snapshot's POSIX file metadata before giving it to the provider.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

const excludedNames = new Set([
  ".git",
  ".agents",
  ".claude",
  ".codex",
  ".cursor",
  ".gemini",
  ".grok",
  ".mcp.json",
  "agents.md",
  "agents.override.md",
  "claude.md",
  "claude.local.md",
  "gemini.md",
  "grok.md",
]);

async function inspectSnapshot(input: string, platform: NodeJS.Platform): Promise<string> {
  if (!NodePath.isAbsolute(input) || platform === "win32") {
    throw new Error("The reviewer needs an absolute read-only snapshot path on a Unix host.");
  }
  const rootInfo = await NodeFSP.lstat(input);
  if (!rootInfo.isDirectory() || (rootInfo.mode & 0o222) !== 0) {
    throw new Error("The review snapshot must be a read-only directory.");
  }
  const root = await NodeFSP.realpath(input);
  const directories = [root];
  for (const directory of directories) {
    for (const name of await NodeFSP.readdir(directory)) {
      if (excludedNames.has(name.toLowerCase())) {
        throw new Error("The review snapshot contains repository instructions or settings.");
      }
      const entry = NodePath.join(directory, name);
      const info = await NodeFSP.lstat(entry);
      if (
        (info.mode & 0o222) !== 0 ||
        !(info.isDirectory() || (info.isFile() && info.nlink === 1))
      ) {
        throw new Error("The review snapshot contains a writable file, link, or special entry.");
      }
      if (info.isDirectory()) directories.push(entry);
    }
  }
  return root;
}

export const validateReviewSnapshot = Effect.fn("validateReviewSnapshot")(function* (
  input: string,
) {
  const platform = yield* HostProcess.Platform;
  return yield* Effect.tryPromise({
    try: () => inspectSnapshot(input, platform),
    catch: (cause) => cause,
  });
});

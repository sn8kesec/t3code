import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";

import { rightPanelHostRef, useRightPanelStore } from "../rightPanelStore";
import { readProject, readThreadShell } from "../state/entities";

export function openWorkspaceFileInPanel(
  threadRef: ScopedThreadRef,
  sourceRoot: string | undefined,
  path: string,
  line?: number,
): void {
  const host = rightPanelHostRef(threadRef);
  const shell = readThreadShell(host);
  const hostRoot =
    shell?.worktreePath ??
    (shell
      ? readProject(scopeProjectRef(host.environmentId, shell.projectId))?.workspaceRoot
      : undefined);

  // A hosted panel can resolve a relative path in a different checkout, even while its shell loads.
  const needsSourcePath = hostRoot === undefined ? host !== threadRef : hostRoot !== sourceRoot;
  useRightPanelStore
    .getState()
    .openFile(
      threadRef,
      sourceRoot && needsSourcePath ? resolveWorkspaceFilePath(path, sourceRoot) : path,
      line,
    );
}

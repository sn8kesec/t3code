import type { AgentActivityFilter } from "@t3tools/contracts";

export interface SavedAgentActivityFilter {
  readonly filter: AgentActivityFilter;
  /** The link state's read time when the save started. */
  readonly readBefore: number;
}

/**
 * The saved filter while no link state read taken after the save has landed, else null.
 * The editor stays locked meanwhile, so a second edit always builds on what the host stored.
 */
export function pendingAgentActivityFilter(
  saved: SavedAgentActivityFilter | null,
  linkState: {
    readonly error: string | null;
    readonly isPending: boolean;
    readonly updatedAt: number;
  },
): AgentActivityFilter | null {
  if (saved === null || linkState.error !== null) return null;
  return linkState.isPending || linkState.updatedAt <= saved.readBefore ? saved.filter : null;
}

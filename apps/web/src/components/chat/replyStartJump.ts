// The chat view owns the timeline's scroll; the command palette reaches it here.
let activeJump: (() => boolean) | null = null;

export function registerReplyStartJump(jump: () => boolean): () => void {
  activeJump = jump;
  return () => {
    if (activeJump === jump) activeJump = null;
  };
}

/** False when no chat view is mounted or its thread has no reply yet. */
export function jumpToReplyStart(): boolean {
  return activeJump?.() ?? false;
}

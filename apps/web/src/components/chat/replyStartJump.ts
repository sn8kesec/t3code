// The chat view owns the timeline's scroll; the command palette reaches it here.
interface ReplyStartJump {
  readonly hasReply: () => boolean;
  /** False when the thread has no reply yet. */
  readonly jump: () => boolean;
}

let active: ReplyStartJump | null = null;

export function registerReplyStartJump(jump: ReplyStartJump): () => void {
  active = jump;
  return () => {
    if (active === jump) active = null;
  };
}

/** Whether a mounted chat view shows a reply to jump to. */
export function canJumpToReplyStart(): boolean {
  return active?.hasReply() ?? false;
}

export function jumpToReplyStart(): boolean {
  return active?.jump() ?? false;
}

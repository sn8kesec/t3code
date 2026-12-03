import type { PreviewMiniPlayerFrame } from "../preview/previewMiniPlayerLayout";
import { DETAILS_CARD_CLEARANCE } from "./chatCanvasLayout";

export const THREAD_DETAILS_CARD_GAP = 12;
// Keep in sync with --thread-details-panel-width.
const THREAD_DETAILS_CARD_WIDTH = 280;
export const MIN_THREAD_DETAILS_CARD_HEIGHT = 160;
const MIN_PINNED_WIDTH = 192;
const MIN_CHAT_WIDTH_WITH_PIN = 256;
const MAX_STACKED_HEIGHT = 220;

interface ThreadDetailsCardPlacement {
  x: number;
  right: number;
  width: number;
  y: number;
  height: number;
  stacked?: true;
}

export function resolveThreadDetailsCardDensity(
  height: number,
  content: { full: number; compact: number },
) {
  if (content.full === 0 || content.full <= height) return "full";
  if (content.compact === 0 || content.compact <= height) return "compact";
  return "essential";
}

export function resolveThreadDetailsCardLayout({
  container,
  narrowestWidth = container.width,
  preferredWidth = THREAD_DETAILS_CARD_WIDTH,
  pinned = false,
  lane,
  frame,
  overlapsDetailsCard = false,
  topInset = 0,
}: {
  container: { width: number; height: number };
  // While a panel animates the container, the card fits only if it fits at both ends.
  narrowestWidth?: number;
  preferredWidth?: number;
  pinned?: boolean;
  lane: { padding: number; minChatWidth: number };
  frame: PreviewMiniPlayerFrame | null;
  overlapsDetailsCard?: boolean;
  topInset?: number;
}): ThreadDetailsCardPlacement | null {
  const gap = THREAD_DETAILS_CARD_GAP;
  // The transition ends are sampled once, so a resize mid-animation can leave them
  // wider than the container is now.
  const fitWidth = Math.min(narrowestWidth, container.width);
  const width = pinned
    ? Math.min(
        preferredWidth,
        Math.floor(
          fitWidth - gap - DETAILS_CARD_CLEARANCE - lane.padding * 2 - MIN_CHAT_WIDTH_WITH_PIN,
        ),
      )
    : preferredWidth;
  if (width < (pinned ? MIN_PINNED_WIDTH : 1)) return null;
  if (!pinned && fitWidth - width - gap - DETAILS_CARD_CLEARANCE - lane.padding < lane.minChatWidth)
    return null;
  const x = container.width - width - gap;
  const y = gap + topInset;
  const height =
    overlapsDetailsCard && frame && frame.x + frame.width > x - gap && frame.x < x + width + gap
      ? Math.min(container.height - y - gap, frame.y - y - gap)
      : container.height - y - gap;
  if (height < MIN_THREAD_DETAILS_CARD_HEIGHT) return null;
  return {
    x,
    right: gap,
    width,
    y,
    height,
  };
}

export function resolveStackedThreadDetailsCardLayout({
  container,
  topInset,
  composerHeight,
}: {
  container: { width: number; height: number };
  topInset: number;
  composerHeight: number;
}): ThreadDetailsCardPlacement | null {
  const gap = THREAD_DETAILS_CARD_GAP;
  const width = container.width - gap * 2;
  const height = Math.min(
    MAX_STACKED_HEIGHT,
    Math.floor(container.height - topInset - gap * 3 - Math.max(200, composerHeight + 84)),
  );
  if (width < MIN_PINNED_WIDTH || height < MIN_THREAD_DETAILS_CARD_HEIGHT) return null;
  return { x: gap, right: gap, y: topInset + gap, width, height, stacked: true };
}

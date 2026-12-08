import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";

// Whether the details popover is showing. The saved pin cannot decide it: a pinned card
// that loses its room must hide, not float over the chat.
export const useThreadDetailsPopoverStore = create<{
  openThreadKey: string | null;
  preservePin: boolean;
  setOpen: (ref: ScopedThreadRef, open: boolean, preservePin?: boolean) => void;
}>((set) => ({
  openThreadKey: null,
  preservePin: false,
  setOpen: (ref, open, preservePin = false) =>
    set((state) => {
      const key = scopedThreadKey(ref);
      const next = open ? key : state.openThreadKey === key ? null : state.openThreadKey;
      return next === state.openThreadKey ? state : { openThreadKey: next, preservePin };
    }),
}));

export function selectThreadDetailsPopoverOpen(
  openThreadKey: string | null,
  ref: ScopedThreadRef | null | undefined,
): boolean {
  return ref != null && openThreadKey === scopedThreadKey(ref);
}

export function setThreadDetailsPopoverOpen(ref: ScopedThreadRef, open: boolean): void {
  const popover = useThreadDetailsPopoverStore.getState();
  if (open === selectThreadDetailsPopoverOpen(popover.openThreadKey, ref)) return;
  const panel = useRightPanelStore.getState();
  // A peek at an already pinned card must not change its saved visibility.
  const preservePin = open
    ? selectThreadPanelOpen(panel.threadPanelVisibilityByThreadKey, ref, "popover")
    : popover.preservePin;
  popover.setOpen(ref, open, preservePin);
  if (!preservePin) panel.setThreadPanelOpen(ref, open);
}

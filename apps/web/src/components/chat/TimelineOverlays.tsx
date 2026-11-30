import { T } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, PaperclipIcon } from "lucide-react";

import { Button } from "../ui/button";

export function WorkspaceFileDropOverlay() {
  return (
    <div
      className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/[0.035]"
      data-chat-workspace-drop-overlay="true"
    >
      <div
        role="status"
        className="flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium text-foreground shadow-lg"
      >
        <PaperclipIcon className="size-4 text-primary" aria-hidden="true" />
        <T>Drop files to attach</T>
      </div>
    </div>
  );
}

/**
 * Sits `bottom` pixels up, clear of the composer and its attached banners. Each button shows
 * only while its target is out of view; the summary names what waits at the end of the timeline.
 */
export function TimelineJumpButtons(props: {
  readonly bottom: number;
  readonly scrollToEnd: { readonly summary: string | null; readonly run: () => void } | null;
  readonly onJumpToReplyStart: (() => void) | null;
}) {
  return (
    <div
      className="chat-scroll-to-bottom pointer-events-none absolute z-30 flex justify-center py-1.5"
      style={{ bottom: props.bottom }}
    >
      <div className="flex gap-1.5" data-timeline-jump-buttons="true">
        {props.onJumpToReplyStart === null ? null : (
          <Button
            data-jump-to-reply-start="true"
            onPointerDown={(event) => event.preventDefault()}
            onClick={props.onJumpToReplyStart}
            className="pointer-events-auto"
            size="xs"
            variant="glass"
          >
            <ChevronUpIcon className="size-3.5" />
            <T>Start of reply</T>
          </Button>
        )}
        {props.scrollToEnd === null ? null : (
          <Button
            data-scroll-to-end="true"
            onPointerDown={(event) => event.preventDefault()}
            onClick={props.scrollToEnd.run}
            className="pointer-events-auto"
            size="xs"
            variant="glass"
          >
            <ChevronDownIcon className="size-3.5" />
            <T>Scroll to end</T>
            {props.scrollToEnd.summary === null ? null : (
              <span className="text-muted-foreground">
                <span aria-hidden>· </span>
                {props.scrollToEnd.summary}
              </span>
            )}
          </Button>
        )}
      </div>
    </div>
  );
}

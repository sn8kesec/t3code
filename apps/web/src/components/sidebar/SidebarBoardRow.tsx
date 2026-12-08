import type { EnvironmentId } from "@t3tools/contracts";
import { Link, useLocation } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { Columns3Icon } from "lucide-react";

import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { boardQueues } from "../board/boardQueues";
import { usePublishedBoard } from "../board/usePublishedBoard";

export function SidebarBoardRow({
  environmentId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const location = useLocation({ select: (state) => state.pathname });
  const { canRead, published, view, hostMismatch } = usePublishedBoard(environmentId);
  const enabled = canRead && location !== "/board";
  useLiveRefresh(enabled && !published.isPending ? () => published.refresh() : null, {
    enabled,
    key: `sidebar-board-${environmentId}`,
    intervalMs: 10_000,
  });
  const inbox = view && !hostMismatch ? boardQueues(view).inbox.length : 0;
  return (
    <li className="list-none">
      <Link
        to="/board"
        search={{ environment: environmentId }}
        data-sidebar-row="chief-board"
        data-testid="sidebar-chief-board"
        onClick={onOpen}
        className="flex h-9 items-center gap-2.5 rounded-(--control-radius) px-2.5 text-sm font-medium outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-sidebar-row-active"
      >
        <Columns3Icon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground" />
        <T>Board</T>
        {inbox > 0 && (
          <span
            className="ms-auto text-xs tabular-nums"
            aria-label={gt("Inbox items: {count}", { count: inbox })}
          >
            {inbox}
          </span>
        )}
      </Link>
    </li>
  );
}

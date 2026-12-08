import type { EnvironmentId } from "@t3tools/contracts";
import { Link, useMatch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { Columns3Icon } from "lucide-react";

import { useSidebarVisibility } from "~/components/ui/sidebar";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { usePrimaryEnvironmentId } from "~/state/environments";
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
  const sidebarVisible = useSidebarVisibility();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const viewingSameBoard = useMatch({
    from: "/_chat/board",
    shouldThrow: false,
    select: (match) => (match.search.environment ?? primaryEnvironmentId) === environmentId,
  });
  const { canRead, published, view, hostMismatch } = usePublishedBoard(environmentId);
  const enabled = sidebarVisible && canRead && !viewingSameBoard;
  useLiveRefresh(enabled && !published.isPending ? () => published.refresh() : null, {
    enabled,
    key: `board-${environmentId}`,
    intervalMs: 10_000,
    refreshWhileIdle: true,
  });
  const actionableCount = view && !hostMismatch ? boardQueues(view).actionableCount : 0;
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
        {actionableCount > 0 && (
          <span
            className="ms-auto text-xs tabular-nums"
            aria-label={gt("Board items awaiting your action: {count}", { count: actionableCount })}
          >
            {actionableCount}
          </span>
        )}
      </Link>
    </li>
  );
}

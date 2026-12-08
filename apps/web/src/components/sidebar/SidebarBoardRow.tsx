import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import { Columns3Icon } from "lucide-react";

export function SidebarBoardRow({
  environmentId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: () => void;
}) {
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
      </Link>
    </li>
  );
}

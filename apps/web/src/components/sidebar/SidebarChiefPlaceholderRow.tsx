import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import { CircleAlertIcon, MessageSquareIcon } from "lucide-react";

const rowClassName =
  "flex h-9 items-center gap-2.5 rounded-(--control-radius) px-2.5 text-sm font-medium outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-sidebar-row-active";

// The designated Chief's shell is not loaded (for example, an older settled thread).
export function SidebarUnloadedChiefRow({
  environmentId,
  threadId,
  title,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly onOpen: () => void;
}) {
  return (
    <li className="list-none">
      <Link
        to="/$environmentId/$threadId"
        params={{ environmentId, threadId }}
        data-sidebar-row="chief"
        data-testid="sidebar-chief-unloaded"
        onClick={onOpen}
        className={rowClassName}
      >
        <MessageSquareIcon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground" />
        <span className="min-w-0 truncate">{title}</span>
      </Link>
    </li>
  );
}

export function SidebarUnavailableChiefRow({
  canFix,
  onOpen,
}: {
  // Only the desktop owner sees the Chief controls in Settings.
  readonly canFix: boolean;
  readonly onOpen: () => void;
}) {
  if (!canFix) {
    return (
      <li
        className="flex h-9 list-none items-center gap-2.5 px-2.5 text-sm font-medium text-sidebar-muted-foreground"
        data-sidebar-row="chief"
        data-testid="sidebar-chief-unavailable"
      >
        <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
        <T>Chief unavailable</T>
      </li>
    );
  }
  return (
    <li className="list-none">
      <Link
        to="/settings/general"
        data-sidebar-row="chief"
        data-testid="sidebar-chief-unavailable"
        onClick={onOpen}
        className={`${rowClassName} text-sidebar-muted-foreground`}
      >
        <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
        <T>Chief unavailable</T>
      </Link>
    </li>
  );
}

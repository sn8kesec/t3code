import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT } from "gt-react";
import { GripVerticalIcon } from "lucide-react";
import type { CSSProperties, ReactNode, RefCallback } from "react";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { Button } from "../ui/button";
import { sidebarFolderRowId } from "./SidebarProjectFolderHeader";

export function SortableProjectPickerItem({
  project,
  children,
}: {
  project: SidebarProjectSnapshot | null;
  children: (
    props: { ref?: RefCallback<HTMLDivElement>; style?: CSSProperties },
    handle?: ReactNode,
  ) => ReactNode;
}) {
  const gt = useGT();
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    isDragging,
    transform,
    transition,
  } = useSortable({
    id: sidebarFolderRowId(project?.projectKey ?? "all"),
    disabled: project === null,
    data: { label: project?.displayName, orderGroup: project?.pinned },
  });
  if (!project) return children({});
  return children(
    {
      ref: setNodeRef,
      style: {
        transform: CSS.Translate.toString(transform),
        transition,
        zIndex: isDragging ? 1 : undefined,
        position: "relative",
      },
    },
    <Button
      {...attributes}
      {...listeners}
      ref={setActivatorNodeRef}
      size="icon-xs"
      variant="ghost-muted"
      className="cursor-grab"
      aria-label={gt("Reorder {name}", { name: project.displayName })}
      onPointerDown={(event) => {
        listeners?.onPointerDown?.(event);
        event.stopPropagation();
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <GripVerticalIcon aria-hidden />
    </Button>,
  );
}

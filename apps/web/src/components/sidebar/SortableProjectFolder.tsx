import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT } from "gt-react";
import { GripVerticalIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";

export function SortableProjectFolder({
  id,
  label,
  disabled,
  pinned,
  children,
}: {
  id: string;
  label: string;
  disabled: boolean;
  pinned: boolean;
  children: (handle: ReactNode) => ReactNode;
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
    id,
    disabled,
    data: { label, projectFolder: true, orderGroup: pinned },
  });
  return (
    <li
      ref={setNodeRef}
      role="presentation"
      className={cn("relative mt-2 list-none first:mt-0", isDragging && "z-20")}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
      }}
    >
      <ul role="presentation" className="flex flex-col gap-px">
        {children(
          disabled ? null : (
            <Button
              {...attributes}
              {...listeners}
              ref={setActivatorNodeRef}
              size="icon-xs"
              variant="ghost-muted"
              className="absolute top-1 left-0 cursor-grab"
              aria-label={gt("Reorder {name}", { name: label })}
            >
              <GripVerticalIcon aria-hidden />
            </Button>
          ),
        )}
      </ul>
    </li>
  );
}

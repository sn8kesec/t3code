import { DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT } from "gt-react";
import { GripVerticalIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { resolveDetailsOrder } from "../../manualOrder";
import { saveThreadDetailsOrder } from "../../manualOrderPreferences";
import { useUiStateStore } from "../../uiStateStore";
import {
  reorderCollision,
  reorderKeyboardCoordinates,
  reorderTarget,
  startReorder,
  useReorderAccessibility,
} from "../ManualOrderDrag";
import { Button } from "../ui/button";
import type { ThreadDetailsItemId } from "./threadDetailsItems";

export type ThreadDetailsSectionEntry = {
  id: ThreadDetailsItemId;
  label: string;
  content: ReactNode;
};

function SortableDetailsSection({ id, label, content }: ThreadDetailsSectionEntry) {
  const gt = useGT();
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    isDragging,
    transform,
    transition,
  } = useSortable({ id, data: { label } });
  return (
    <div
      ref={setNodeRef}
      data-thread-details-section={id}
      className={cn(
        "group/details-section relative pl-5 [&:not(:has(>section:not(:has(>div:last-child:empty))))]:hidden",
        isDragging && "z-10 bg-popover shadow-md",
      )}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
      }}
    >
      <span className="absolute top-2 left-0 opacity-0 focus-within:opacity-100 group-hover/details-section:opacity-100 pointer-coarse:opacity-100">
        <Button
          {...attributes}
          {...listeners}
          ref={setActivatorNodeRef}
          size="icon-xs"
          variant="ghost-muted"
          className="cursor-grab"
          aria-label={gt("Reorder {name}", { name: label })}
        >
          <GripVerticalIcon aria-hidden />
        </Button>
      </span>
      {content}
    </div>
  );
}

export function ThreadDetailsOrder({ entries }: { entries: readonly ThreadDetailsSectionEntry[] }) {
  const saved = useUiStateStore((state) => state.threadDetailsOrder);
  const ordered = resolveDetailsOrder(entries, saved);
  const fullOrder = ordered.map(({ id }) => id);
  const visible = ordered.filter(({ content }) => content != null);
  const accessibility = useReorderAccessibility();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: reorderKeyboardCoordinates }),
  );
  return (
    <DndContext
      accessibility={accessibility}
      sensors={sensors}
      collisionDetection={reorderCollision}
      modifiers={[restrictToVerticalAxis]}
      onDragStart={({ active }) => startReorder(active)}
      onDragEnd={(event) => {
        const target = reorderTarget(event);
        if (target) saveThreadDetailsOrder(fullOrder, String(event.active.id), target);
      }}
    >
      <SortableContext items={visible.map(({ id }) => id)} strategy={verticalListSortingStrategy}>
        {visible.map((entry) => (
          <SortableDetailsSection key={entry.id} {...entry} />
        ))}
      </SortableContext>
    </DndContext>
  );
}

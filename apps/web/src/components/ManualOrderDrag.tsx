import {
  closestCenter,
  pointerWithin,
  type Active,
  type DragEndEvent,
  type CollisionDetection,
  type DndContext,
  type KeyboardCoordinateGetter,
} from "@dnd-kit/core";
import type { ComponentProps } from "react";
import { useGT } from "gt-react";

// A keyboard step selects an adjacent item. Its collision must survive different row
// heights and scroll bounds, which can keep the dragged rectangle short of that item.
const keyboardTargets = new WeakMap<Active["data"], string>();

export function startReorder(active: Active) {
  keyboardTargets.delete(active.data);
}

export function reorderTarget({ active, activatorEvent, over }: DragEndEvent): string | null {
  const target =
    activatorEvent instanceof KeyboardEvent ? keyboardTargets.get(active.data) : over?.id;
  return target == null ? null : String(target);
}

export const reorderCollision: CollisionDetection = (args) => {
  const group = args.active.data.current?.sortable?.containerId;
  const containers = args.droppableContainers.filter(
    ({ data, id }) =>
      data.current?.sortable?.containerId === group &&
      data.current?.orderGroup === args.active.data.current?.orderGroup &&
      (id === args.active.id || args.droppableRects.get(id)?.height),
  );
  const keyboardTarget = args.pointerCoordinates === null && keyboardTargets.get(args.active.data);
  if (keyboardTarget && containers.some(({ id }) => id === keyboardTarget)) {
    return [{ id: keyboardTarget }];
  }
  const scoped = { ...args, droppableContainers: containers };
  return args.pointerCoordinates === null ? closestCenter(scoped) : pointerWithin(scoped);
};

export const reorderKeyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
  if (event.code !== "ArrowUp" && event.code !== "ArrowDown") return;
  event.preventDefault();
  const { active, collisionRect, droppableContainers, droppableRects, over } = args.context;
  const items: readonly string[] = active?.data.current?.sortable?.items ?? [];
  if (!active || !collisionRect) return;
  const direction = event.code === "ArrowDown" ? 1 : -1;
  const start = items.indexOf(keyboardTargets.get(active.data) ?? String(over?.id ?? active.id));
  for (let index = start + direction; index >= 0 && index < items.length; index += direction) {
    const id = items[index]!;
    const rect = droppableRects.get(id);
    const target = droppableContainers.get(id);
    if (
      !target ||
      target.disabled ||
      !rect?.height ||
      target.data.current?.orderGroup !== active.data.current?.orderGroup
    )
      continue;
    keyboardTargets.set(active.data, id);
    return { x: args.currentCoordinates.x, y: rect.top + (rect.height - collisionRect.height) / 2 };
  }
};

export function useReorderAccessibility(): NonNullable<
  ComponentProps<typeof DndContext>["accessibility"]
> {
  const gt = useGT();
  return {
    screenReaderInstructions: {
      draggable: gt(
        "Press Space to pick up an item. Use the arrow keys to move it, Space to drop it, or Escape to cancel.",
      ),
    },
    announcements: {
      onDragStart: ({ active }) =>
        gt("Picked up {name}, position {position} of {total}.", {
          name: String(active.data.current?.label ?? active.id),
          position: Number(active.data.current?.sortable?.index ?? 0) + 1,
          total: Number(active.data.current?.sortable?.items.length ?? 1),
        }),
      onDragOver: ({ over }) => {
        const sortable = over?.data.current?.sortable;
        if (!sortable) return;
        return gt("Position {position} of {total}.", {
          position: Number(sortable.index) + 1,
          total: Number(sortable.items.length),
        });
      },
      onDragEnd: ({ active, over }) => {
        const sortable = over?.data.current?.sortable;
        const target = keyboardTargets.get(active.data);
        const items: readonly string[] = active.data.current?.sortable?.items ?? [];
        const position = target === undefined ? sortable?.index : items.indexOf(target);
        return typeof position === "number" && position >= 0
          ? gt("Dropped {name} at position {position} of {total}.", {
              name: String(active.data.current?.label ?? active.id),
              position: position + 1,
              total: target === undefined ? Number(sortable?.items.length) : items.length,
            })
          : gt("Reordering cancelled.");
      },
      onDragCancel: () => gt("Reordering cancelled."),
    },
  };
}

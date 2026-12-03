export function moveManualOrder(
  order: readonly string[],
  active: string,
  target: string,
): string[] | null {
  const from = order.indexOf(active);
  const to = order.indexOf(target);
  if (from < 0 || to < 0 || from === to) return null;
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, active);
  return next;
}

export function resolveFolderThreadOrder<T extends { createdAt: string }>(
  automatic: readonly T[],
  saved: readonly string[] | undefined,
  key: (thread: T) => string,
): readonly T[] {
  if (!saved?.length) return automatic;
  const byKey = new Map(automatic.map((thread) => [key(thread), thread]));
  const known = saved.flatMap((id) => {
    const thread = byKey.get(id);
    byKey.delete(id);
    return thread ? [thread] : [];
  });
  const added = [...byKey.values()].sort(
    (left, right) =>
      right.createdAt.localeCompare(left.createdAt) || key(left).localeCompare(key(right)),
  );
  return [...added, ...known];
}

export function resolveDetailsOrder<T extends { id: string }>(
  defaults: readonly T[],
  saved: readonly string[],
): readonly T[] {
  if (saved.length === 0) return defaults;
  const byId = new Map<string, T>(defaults.map((item) => [item.id, item]));
  const ordered = saved.flatMap((id) => {
    const item = byId.get(id);
    byId.delete(id);
    return item ? [item] : [];
  });
  for (const [index, item] of defaults.entries()) {
    if (byId.has(item.id)) ordered.splice(index, 0, item);
  }
  return ordered;
}

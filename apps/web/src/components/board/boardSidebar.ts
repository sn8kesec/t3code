export function findPinnedChief<T extends { readonly title: string }>(pinned: readonly T[]) {
  const matches = pinned.filter((thread) => thread.title.trim().toLowerCase() === "chief");
  return matches.length === 1 ? matches[0] : undefined;
}

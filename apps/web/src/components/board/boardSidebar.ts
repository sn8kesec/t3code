export function findPinnedChief<T extends { readonly title: string }>(pinned: readonly T[]) {
  return pinned.find((thread) => thread.title.trim().toLowerCase() === "chief");
}

import type { ChiefDesignation, EnvironmentId, ThreadId } from "@t3tools/contracts";

export function findPinnedChief<T extends { readonly title: string }>(pinned: readonly T[]) {
  const matches = pinned.filter((thread) => thread.title.trim().toLowerCase() === "chief");
  return matches.length === 1 ? matches[0] : undefined;
}

export interface PrimaryChiefDesignation {
  readonly environmentId: EnvironmentId;
  // Undefined while loading or from a server that predates designations.
  readonly designation: ChiefDesignation | undefined;
}

export interface PrimaryChief extends PrimaryChiefDesignation {
  // Only the desktop owner's session may designate.
  readonly canDesignate: boolean;
}

export type ChiefMenuAction = "make-chief" | "stop-chief";

// Designation accepts only an unarchived, unlinked thread of the primary environment.
export function chiefMenuAction(
  primary: PrimaryChief | null,
  thread: {
    readonly environmentId: EnvironmentId;
    readonly id: string;
    readonly archivedAt: string | null;
    readonly linkOrigin: unknown;
  },
): ChiefMenuAction | null {
  if (
    primary === null ||
    !primary.canDesignate ||
    primary.designation === undefined ||
    thread.environmentId !== primary.environmentId ||
    thread.archivedAt !== null ||
    thread.linkOrigin != null
  ) {
    return null;
  }
  return primary.designation.state === "active" && primary.designation.threadId === thread.id
    ? "stop-chief"
    : "make-chief";
}

export type DesignatedChief<T> =
  | { readonly kind: "none" }
  | { readonly kind: "thread"; readonly thread: T }
  | {
      readonly kind: "unloaded";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
    }
  | { readonly kind: "unavailable"; readonly environmentId: EnvironmentId };

// The primary environment's designation decides Chief. "none" leaves the pinned-title fallback.
export function resolveDesignatedChief<
  T extends { readonly environmentId: EnvironmentId; readonly id: ThreadId },
>(primary: PrimaryChiefDesignation | null, threads: readonly T[]): DesignatedChief<T> {
  const designation = primary?.designation;
  if (primary === null || designation === undefined || designation.state === "none") {
    return { kind: "none" };
  }
  if (designation.state === "unavailable") {
    return { kind: "unavailable", environmentId: primary.environmentId };
  }
  const thread = threads.find(
    (candidate) =>
      candidate.environmentId === primary.environmentId && candidate.id === designation.threadId,
  );
  return thread === undefined
    ? {
        kind: "unloaded",
        environmentId: primary.environmentId,
        threadId: designation.threadId,
        title: designation.title,
      }
    : { kind: "thread", thread };
}

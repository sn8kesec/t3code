import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";

interface SupervisableThread {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly supervisorThreadId?: ThreadId | undefined;
}

const keyOf = (environmentId: EnvironmentId, threadId: ThreadId) =>
  scopedThreadKey(scopeThreadRef(environmentId, threadId));

/**
 * Moves each supervised thread out of its section and under its supervisor.
 * Only a pinned thread without a supervisor of its own can take rows, so a
 * stored link that no longer fits leaves its thread where it was.
 */
export function nestSupervisedThreads<T extends SupervisableThread>(sections: {
  readonly pinned: ReadonlyArray<T>;
  readonly active: ReadonlyArray<T>;
  readonly working: ReadonlyArray<T>;
}) {
  const anchors = new Set(
    sections.pinned
      .filter((thread) => thread.supervisorThreadId === undefined)
      .map((thread) => keyOf(thread.environmentId, thread.id)),
  );
  const nestedBySupervisorKey = new Map<string, T[]>();
  const keep = (threads: ReadonlyArray<T>) =>
    threads.filter((thread) => {
      if (thread.supervisorThreadId === undefined) return true;
      const supervisorKey = keyOf(thread.environmentId, thread.supervisorThreadId);
      if (!anchors.has(supervisorKey)) return true;
      const nested = nestedBySupervisorKey.get(supervisorKey);
      if (nested) nested.push(thread);
      else nestedBySupervisorKey.set(supervisorKey, [thread]);
      return false;
    });
  return {
    pinned: keep(sections.pinned),
    active: keep(sections.active),
    working: keep(sections.working),
    nestedBySupervisorKey,
  };
}

/** The threads a "Supervised by" menu offers: those the server would accept, and the current one. */
export function supervisorCandidates<
  T extends SupervisableThread & { readonly pinnedAt: string | null },
>(thread: SupervisableThread, threads: ReadonlyArray<T>): ReadonlyArray<T> {
  const local = threads.filter((other) => other.environmentId === thread.environmentId);
  const supervisesOthers = local.some((other) => other.supervisorThreadId === thread.id);
  return local.filter(
    (other) =>
      other.id === thread.supervisorThreadId ||
      (!supervisesOthers &&
        other.id !== thread.id &&
        other.pinnedAt !== null &&
        other.supervisorThreadId === undefined),
  );
}

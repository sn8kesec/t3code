import type { ProjectLeadSignal } from "@t3tools/client-runtime/state/shell";
import type { ThreadId } from "@t3tools/contracts";
import {
  effectiveSnoozed,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";

export type ThreadNotificationKind = "input" | "completion";

export interface ThreadNotificationObservation {
  /** Status and request key, or status and run without a request, while the thread needs attention. */
  readonly attention: string | null;
  /** The pending request's id, when it has one; null whenever attention is. */
  readonly requestId: string | null;
  /** The thread is idle and its latest run completed. */
  readonly settled: boolean;
  /** When the latest run completed, if it did. */
  readonly completedAt: number | null;
  /** The latest run answers a background-work progress wake, like a Monitor line. */
  readonly backgroundWake: boolean;
}

/** Matches the push relay's completion confirmation: a final wake can start right after a progress wake. */
export const RELEASED_COMPLETION_GRACE_MS = 5_000;

/**
 * Whether completion notifications are suppressed by snooze. A completion that landed
 * during the snooze stays suppressed even when its update is processed after the wake.
 */
export function isSnoozedForNotification(
  thread: ThreadSnoozeShell,
  completedAt: number | null,
  now: number,
): boolean {
  if (effectiveSnoozed(thread, { now: new Date(now).toISOString() })) return true;
  if (completedAt === null) return false;
  if (thread.snoozedAt != null && completedAt < Date.parse(thread.snoozedAt)) return false;
  return effectiveSnoozed(thread, { now: new Date(completedAt).toISOString() });
}

/**
 * `hold` captures what a held completion may use when it happens, so a later delivery can drop
 * channels that lapsed in between; immediate notifications pass `undefined` and capture on delivery.
 */
export function createThreadNotificationGate<Key, Held = never>(
  notify: (key: Key, kind: ThreadNotificationKind, held: Held | undefined) => void,
  hold?: { readonly capture: (key: Key) => Held; readonly discard: (held: Held) => void },
) {
  // The newest completion already notified, or deliberately skipped.
  const handled = new Map<Key, number>();
  // Wake completions waiting out the grace, by completion time; no timer while paused.
  const releases = new Map<
    Key,
    {
      readonly at: number;
      readonly timer: ReturnType<typeof setTimeout> | undefined;
      readonly held: Held | undefined;
    }
  >();
  const release = (key: Key, at: number, held = hold?.capture(key)) => {
    const timer = setTimeout(() => {
      releases.delete(key);
      handled.set(key, at);
      notify(key, "completion", held);
    }, RELEASED_COMPLETION_GRACE_MS);
    releases.set(key, { at, timer, held });
  };
  const skip = (key: Key, at: number | null) => {
    if (at !== null && at > (handled.get(key) ?? -Infinity)) handled.set(key, at);
  };
  const cancel = (key: Key) => {
    const pending = releases.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    releases.delete(key);
    if (pending.held !== undefined) hold?.discard(pending.held);
  };
  // Attention keys with a request id seen since the thread last stopped needing attention.
  const attended = new Map<Key, Set<string>>();
  const attend = (
    key: Key,
    prior: ThreadNotificationObservation | undefined,
    next: ThreadNotificationObservation,
  ): boolean => {
    if (next.attention === null) {
      attended.delete(key);
      return false;
    }
    if (next.requestId === null) return next.attention !== prior?.attention;
    const seen = attended.get(key);
    if (seen?.has(next.attention)) return false;
    if (seen) seen.add(next.attention);
    else attended.set(key, new Set([next.attention]));
    return true;
  };
  return {
    observe(
      key: Key,
      prior: ThreadNotificationObservation | undefined,
      next: ThreadNotificationObservation,
      options: { readonly archived: boolean; readonly quiet: boolean; readonly snoozed: boolean },
    ): void {
      // The grace survives updates that keep the wake's completion; anything else cancels it.
      const pending = releases.get(key);
      const silenced = options.archived || options.quiet || options.snoozed;
      if (pending?.at === next.completedAt && !silenced) {
        if (pending.timer === undefined) release(key, pending.at, pending.held);
        return;
      }
      cancel(key);
      // The first sighting, archived or snoozed threads, and stopped or silent runs never notify completion.
      if (!prior || silenced) skip(key, next.completedAt);
      const fresh = attend(key, prior, next);
      if (!prior || options.archived) return;
      if (fresh) {
        notify(key, "input", undefined);
        return;
      }
      const at = next.completedAt;
      if (!next.settled || at === null || at <= (handled.get(key) ?? -Infinity)) return;
      if (next.backgroundWake) {
        release(key, at);
        return;
      }
      handled.set(key, at);
      notify(key, "completion", undefined);
    },
    /** Stops grace timers while the snapshot is stale; the next observation restarts or drops them. */
    pause(): void {
      for (const [key, pending] of releases) {
        clearTimeout(pending.timer);
        releases.set(key, { ...pending, timer: undefined });
      }
    },
    /** Forgets threads that left the snapshot. */
    retain(keys: ReadonlySet<Key>): void {
      for (const key of handled.keys()) if (!keys.has(key)) handled.delete(key);
      for (const key of releases.keys()) if (!keys.has(key)) cancel(key);
      for (const key of attended.keys()) if (!keys.has(key)) attended.delete(key);
    },
    clear(): void {
      for (const key of releases.keys()) cancel(key);
      handled.clear();
      attended.clear();
    },
  };
}

/** What this connection has heard about an environment's Chief; `Unknown` until it hears. */
export type ChiefBinding =
  | { readonly _tag: "Unknown" }
  | { readonly _tag: "Known"; readonly threadId: ThreadId | null };

export type CompletionRole = "chief" | "lead" | "skip";

/**
 * Decides once, when the completion happens, whether a thread may alert as Chief or as its
 * project's Lead. An unknown binding never matches; `degraded` names the unknown ones.
 */
export function decideCompletionRole(
  threadId: ThreadId,
  chief: ChiefBinding,
  lead: ProjectLeadSignal,
): { readonly role: CompletionRole; readonly degraded: ReadonlyArray<"chief" | "lead"> } {
  if (chief._tag === "Known" && chief.threadId === threadId) return { role: "chief", degraded: [] };
  if (lead._tag === "Lead" && lead.threadId === threadId) return { role: "lead", degraded: [] };
  const degraded: Array<"chief" | "lead"> = [];
  if (chief._tag === "Unknown") degraded.push("chief");
  if (lead._tag === "Unknown") degraded.push("lead");
  return { role: "skip", degraded };
}

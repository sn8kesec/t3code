import type { B1Case } from "./matrix.ts";

// Records B1 needs that today's schema has no table or field for. Fixtures carry these as
// in-memory values only; nothing here is written to a database.
export const B1_PLACEHOLDERS = [
  {
    name: "work item",
    shape: "id, owner, revision, generation, fixed target",
    cases: ["T2", "T3", "C1", "C2", "C3", "C4", "C6"],
  },
  {
    name: "wait",
    shape: "two independent waits per work item, each with its own revision",
    cases: ["T7", "C2", "C4", "C7"],
  },
  {
    name: "operation receipt",
    shape: "operation ID scoped to domain and authenticated actor, canonical request, response",
    cases: ["T2", "T3", "C1", "C3", "C6", "C7"],
  },
  {
    name: "delivery outbox",
    shape: "effect ID, destination, kind, payload, state, attempt count, assigned reconciler",
    cases: ["T2", "T3", "T4", "T5", "T6", "C3", "C6"],
  },
  {
    name: "reservation and claim fence",
    shape: "reservation expiry, claim holder, fence number",
    cases: ["T4", "C5"],
  },
  {
    name: "generation watermark and target binding",
    shape: "current generation per wait and the target it is bound to",
    cases: ["C4", "I1"],
  },
  {
    name: "disposition",
    shape: "acknowledgement or dismissal of one wait revision",
    cases: ["T7", "C7"],
  },
  {
    name: "native read cursor",
    shape: "read cursor kept apart from disposition",
    cases: ["T1", "I1", "I2", "I4"],
  },
  {
    name: "retry limit and tombstone",
    shape: "configured retry limit, exhausted count, retained tombstone for compacted IDs",
    cases: ["C6"],
  },
  {
    name: "change stream cursor and snapshot",
    shape: "client cursor, history horizon, consistent snapshot at one revision",
    cases: ["C6"],
  },
  {
    name: "legacy sender switch",
    shape: "whether the old sender is enabled, to block overlapping senders",
    cases: ["I3"],
  },
  {
    name: "legacy import target",
    shape: "where imported entries, dispositions, outbox suppression and quarantine land",
    cases: ["I1", "I2", "I3", "I4"],
  },
] as const satisfies ReadonlyArray<{
  readonly name: string;
  readonly shape: string;
  readonly cases: ReadonlyArray<B1Case>;
}>;

export interface B1WorkItemPlaceholder {
  readonly workItemId: string;
  readonly ownerThreadId: string;
  readonly revision: number;
  readonly generation: 1;
  readonly target: string;
  readonly waits: readonly [B1WaitPlaceholder, B1WaitPlaceholder];
}

export interface B1WaitPlaceholder {
  readonly waitId: string;
  readonly revision: number;
}

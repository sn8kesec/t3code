import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { nestSupervisedThreads, supervisorCandidates } from "./threadSupervision.ts";

const environmentId = EnvironmentId.make("environment-1");

const thread = (id: string, supervisor?: string, pinned = false) => ({
  environmentId,
  id: ThreadId.make(id),
  supervisorThreadId: supervisor === undefined ? undefined : ThreadId.make(supervisor),
  pinnedAt: pinned ? "2026-01-01T00:00:00.000Z" : null,
  archivedAt: null as string | null,
  lineage: {
    rootThreadId: ThreadId.make(id),
    parentThreadId: null,
    relationshipToParent: null,
  },
});

const ids = (threads: ReadonlyArray<{ readonly id: ThreadId }>) => threads.map((t) => t.id);

const nest = (input: Partial<Parameters<typeof nestSupervisedThreads>[0]>) => {
  const result = nestSupervisedThreads({ pinned: [], active: [], working: [], ...input });
  return {
    pinned: ids(result.pinned),
    active: ids(result.active),
    working: ids(result.working),
    nested: Object.fromEntries(
      [...result.nestedBySupervisorKey].map(([key, threads]) => [key, ids(threads)]),
    ),
  };
};

describe("nestSupervisedThreads", () => {
  it("moves pinned, active and working threads under a pinned supervisor", () => {
    expect(
      nest({
        pinned: [thread("chief", undefined, true), thread("pin", "chief", true)],
        active: [thread("active", "chief"), thread("other")],
        working: [thread("running", "chief")],
      }),
    ).toEqual({
      pinned: ["chief"],
      active: ["other"],
      working: [],
      nested: { "environment-1:chief": ["pin", "active", "running"] },
    });
  });

  it("leaves a thread in place while its supervisor is not in the pinned list", () => {
    // Covers an unpinned, settled, snoozed, archived, deleted or filtered-out supervisor.
    expect(nest({ active: [thread("chief"), thread("child", "chief")] })).toEqual({
      pinned: [],
      active: ["chief", "child"],
      working: [],
      nested: {},
    });
  });

  it("does not nest a pair that supervises each other", () => {
    const pinned = [thread("a", "b", true), thread("b", "a", true)];
    expect(nest({ pinned })).toMatchObject({ pinned: ["a", "b"], nested: {} });
  });

  it("nests one level only", () => {
    expect(
      nest({
        pinned: [thread("top", undefined, true), thread("middle", "top", true)],
        active: [thread("leaf", "middle")],
      }),
    ).toEqual({
      pinned: ["top"],
      active: ["leaf"],
      working: [],
      nested: { "environment-1:top": ["middle"] },
    });
  });

  it("never moves the root thread, and still nests under it", () => {
    const root = thread("chief", "boss", true);
    expect(
      nest({ root, pinned: [thread("boss", undefined, true), root, thread("child", "chief")] }),
    ).toMatchObject({ pinned: ["boss", "chief"], nested: { "environment-1:chief": ["child"] } });
  });

  it("keeps a link inside its environment", () => {
    const elsewhere = { ...thread("child", "chief"), environmentId: EnvironmentId.make("other") };
    expect(nest({ pinned: [thread("chief", undefined, true)], active: [elsewhere] })).toMatchObject(
      { active: ["child"], nested: {} },
    );
  });
});

describe("supervisorCandidates", () => {
  const threads = [
    thread("chief", undefined, true),
    thread("supervised-pin", "chief", true),
    thread("loose"),
  ];

  it("offers unsupervised pinned threads", () => {
    expect(ids(supervisorCandidates(threads[2]!, threads))).toEqual(["chief"]);
  });

  it("keeps the current supervisor after it is unpinned", () => {
    const child = thread("child", "loose");
    expect(ids(supervisorCandidates(child, [...threads, child]))).toEqual(["chief", "loose"]);
  });

  it("ignores archived threads, as the server does", () => {
    const at = "2026-01-02T00:00:00.000Z";
    const archivedPin = { ...thread("archived", undefined, true), archivedAt: at };
    const archivedChild = { ...thread("old-child", "loose"), archivedAt: at };
    expect(
      ids(supervisorCandidates(threads[2]!, [...threads, archivedPin, archivedChild])),
    ).toEqual(["chief"]);
  });

  it("offers nothing to a thread that supervises another", () => {
    expect(supervisorCandidates(threads[0]!, threads)).toEqual([]);
  });
});

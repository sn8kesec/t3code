import { BoardPublishedView } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { boardAskIdentity, boardQueues, boardStackReferences, type BoardRow } from "./boardQueues";
import sample from "./fixtures/board-view.sample.json";

const decode = Schema.decodeUnknownSync(BoardPublishedView);

describe("published Board queues", () => {
  it("uses the publisher's visible rows, including folded and ungrouped pull requests", () => {
    const view = decode(sample);
    const queues = boardQueues(view);
    expect(queues.inbox.map((row) => row.action)).toEqual(["answer"]);
    expect(queues.merges.map((row) => row.id)).toEqual(["pr:acme/orchard#1", "pr:acme/river#4"]);
    expect(queues.merges.at(-1)?.project?.id).toBeNull();
    expect(queues.waitingForMerge.map((row) => row.pr?.number)).toEqual([2]);
    expect(queues.actionableCount).toBe(3);
    expect(view.projects?.map((project) => project.id)).toEqual([
      "granite",
      "meadow",
      "moss",
      "orchard",
    ]);
    expect(view.readiness?.["acme/orchard#2"]?.gaps).toEqual(["wrong_base"]);
  });

  it("keeps answers and approvals in Inbox even when they mention a pull request", () => {
    const view = decode(sample);
    const row = view.sections.move.find((item) => item.pr !== null)!;
    const cases: ReadonlyArray<BoardRow> = [
      { ...row, id: "answer", action: "answer" },
      { ...row, id: "approval", action: "respond" },
      { ...row, id: "check-thread", action: "check", pr: null },
      { ...row, id: "check-pr", action: "check", who_acts_next: "ci" },
      { ...row, id: "check-merge", action: "check_merge" },
      { ...row, id: "legacy", action: null, decision: "Check, then merge orchard#1" },
      { ...row, id: "pr:acme/granite#3", action: "answer" },
    ];
    const queues = boardQueues({ ...view, sections: { ...view.sections, move: cases } });
    expect(queues.inbox.map(({ id }) => id)).toEqual(["answer", "approval", "check-thread"]);
    expect(queues.merges.map(({ id }) => id)).toEqual(["check-pr", "check-merge", "legacy"]);
    expect(queues.actionableCount).toBe(5);
  });

  it("reads legacy schema 1 and changes the ask identity only when the row or ask time changes", () => {
    const {
      projects: _projects,
      milestones: _milestones,
      readiness: _readiness,
      ...legacy
    } = sample;
    const move = legacy.sections.move.map(({ action: _action, since: _since, ...row }) => row);
    const view = decode({ ...legacy, sections: { ...legacy.sections, move } });
    expect(boardQueues(view).inbox).toHaveLength(1);
    expect(boardQueues(view).merges).toHaveLength(2);
    const row = view.sections.move[0]!;
    expect(boardAskIdentity({ ...row, reason: "Changed context" })).toBe(boardAskIdentity(row));
    const unasked = { ...row, ask: null };
    expect(boardAskIdentity({ ...unasked, since: DateTime.makeUnsafe(0) })).not.toBe(
      boardAskIdentity(unasked),
    );
    const asked = { ...row, ask: { text: "Which trail?", at: DateTime.makeUnsafe(0) } };
    expect(boardAskIdentity({ ...asked, ask: { ...asked.ask, text: "Which map?" } })).not.toBe(
      boardAskIdentity(asked),
    );
    expect(
      boardAskIdentity({ ...asked, ask: { ...asked.ask, at: DateTime.makeUnsafe(1) } }),
    ).not.toBe(boardAskIdentity(asked));
  });

  it("keeps hidden rows out of every section and keeps waiting asks on pull requests", () => {
    const view = decode(sample);
    const [hiddenId] = view.hidden[0]!.rows;
    const template = view.sections.waiting[0]!;
    const hiddenRow = { ...template, id: hiddenId! };
    const ask = { ...template, id: "waiting-ask", action: "answer" };
    const queues = boardQueues({
      ...view,
      sections: {
        move: view.sections.move,
        stuck: [...view.sections.stuck, hiddenRow],
        working: [...view.sections.working, hiddenRow],
        closed: [...view.sections.closed, hiddenRow],
        waiting: [...view.sections.waiting, ask, hiddenRow],
      },
    });
    for (const rows of [queues.stuck, queues.working, queues.closed, queues.waitingForLead]) {
      expect(rows.map(({ id }) => id)).not.toContain(hiddenId);
    }
    expect(queues.waitingForLead.map(({ id }) => id)).toEqual(["waiting-ask"]);
    expect(queues.waitingForMerge.map(({ id }) => id)).toEqual([template.id]);
  });

  it("looks up stack members by repository and number without the pr prefix", () => {
    const row = decode(sample).sections.waiting[0]!;
    expect(boardStackReferences({ ...row, stack: [...row.stack, "pr:acme/orchard#1"] })).toEqual([
      "acme/orchard#1",
    ]);
  });
});

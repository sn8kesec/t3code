import type { BoardPublishedView } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export type BoardRow = BoardPublishedView["sections"]["move"][number];

function needsMergeDecision(row: BoardRow): boolean {
  if (row.pr === null) return false;
  if (row.action != null) {
    return row.action === "merge" || row.action === "check_merge" || row.action === "check";
  }
  return /^(merge|check)\b/i.test(row.decision);
}

export function boardQueues(view: BoardPublishedView) {
  const hidden = new Set(view.hidden.flatMap(({ rows }) => rows));
  const visible = (rows: ReadonlyArray<BoardRow>) => rows.filter((row) => !hidden.has(row.id));
  const waiting = visible(view.sections.waiting);
  const inbox: Array<BoardRow> = [];
  const merges: Array<BoardRow> = [];
  let actionableCount = 0;
  for (const row of visible(view.sections.move)) {
    (needsMergeDecision(row) ? merges : inbox).push(row);
    if (row.who_acts_next === "you") actionableCount++;
  }
  const waitingForMerge = waiting.filter(
    (row) => row.pr !== null && row.action !== "answer" && row.action !== "respond",
  );
  return {
    hidden,
    actionableCount,
    inbox,
    merges,
    stuck: visible(view.sections.stuck),
    working: visible(view.sections.working),
    closed: visible(view.sections.closed),
    waitingForMerge,
    waitingForLead: waiting.filter((row) => !waitingForMerge.includes(row)),
  };
}

export function boardAskIdentity(row: BoardRow): string {
  const at = row.ask?.at ?? row.since;
  return JSON.stringify([
    row.id,
    at == null ? null : DateTime.formatIso(at),
    row.ask?.text ?? null,
  ]);
}

export function boardPullRequestKey(pr: NonNullable<BoardRow["pr"]>): string {
  return `${pr.repository}#${pr.number}`;
}

export function boardStackReferences(row: BoardRow): ReadonlyArray<string> {
  const current = row.pr ? boardPullRequestKey(row.pr) : null;
  return [
    ...new Set(
      row.stack
        .filter((id) => id.startsWith("pr:"))
        .map((id) => id.slice(3))
        .filter((key) => key !== current),
    ),
  ];
}

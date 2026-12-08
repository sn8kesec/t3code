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
  const move = view.sections.move.filter((row) => !hidden.has(row.id));
  const waiting = view.sections.waiting.filter((row) => !hidden.has(row.id));
  const inbox: Array<BoardRow> = [];
  const merges: Array<BoardRow> = [];
  for (const row of move) {
    (needsMergeDecision(row) ? merges : inbox).push(row);
  }
  return {
    inbox,
    merges,
    waitingForMerge: waiting.filter(
      (row) => row.pr !== null && row.action !== "answer" && row.action !== "respond",
    ),
    waitingForLead: waiting.filter((row) => row.pr === null),
  };
}

export function boardAskIdentity(row: BoardRow): string {
  return JSON.stringify([row.id, row.since == null ? null : DateTime.formatIso(row.since)]);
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

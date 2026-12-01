import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { BoardPublishedView } from "./boardView.ts";

const decode = Schema.decodeUnknownSync(BoardPublishedView);

const sample = {
  schema: 1,
  lineage: "fixture-lineage",
  host: { environment: "fixture-mac" },
  generation: 7,
  written: "2026-12-01T18:00:00Z",
  sources: [
    { kind: "github", id: "acme/harbor", name: "Harbor", last_success: null },
    { kind: "t3", id: "project-harbor", name: "Harbor", last_success: "2026-12-01T17:56:00Z" },
  ],
  hidden: [],
  sections: {
    move: [
      {
        id: "pr:acme/harbor#41",
        decision: "Review the export",
        reason: "Waiting for CI",
        who_acts_next: "you",
        blocker: null,
        lead: {
          title: "Harbor Lead",
          environment: "fixture-mac",
          thread: "harbor-lead",
          external: false,
        },
        pr: {
          repository: "acme/harbor",
          number: 41,
          title: "Retry uploads",
          head: "head-sha",
          url: "https://github.com/acme/harbor/pull/41",
        },
        stack: [],
        folded_under: null,
        notes: [],
        depends_on: [{ kind: "github", id: "acme/harbor" }],
        stale: [],
      },
    ],
    stuck: [],
    working: [],
    waiting: [],
    closed: [],
  },
};

it("decodes names and typed sources without using a publisher URL as link authority", () => {
  const view = decode(sample);
  assert.deepStrictEqual(view.sections.move[0]?.pr, {
    repository: "acme/harbor",
    number: 41,
    title: "Retry uploads",
    head: "head-sha",
  });
  assert.deepStrictEqual(
    view.sources.map((source) => source.kind),
    ["github", "t3"],
  );
});

it("rejects unsupported versions and non-date timestamps", () => {
  assert.throws(() => decode({ ...sample, schema: 2 }));
  assert.throws(() => decode({ ...sample, written: "not a timestamp" }));
});

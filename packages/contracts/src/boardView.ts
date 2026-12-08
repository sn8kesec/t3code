import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

const BoardRefreshId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/));

export const BoardRefreshInput = Schema.Struct({
  id: BoardRefreshId,
  op: Schema.Literals(["request", "status"]),
});
export type BoardRefreshInput = typeof BoardRefreshInput.Type;

export const BoardRefreshStatus = Schema.Struct({
  schema: Schema.Literal(1),
  id: BoardRefreshId,
  state: Schema.Literals(["queued", "running", "done", "failed", "interrupted", "unknown"]),
  lineage: Schema.NullOr(TrimmedNonEmptyString),
  generation: Schema.NullOr(NonNegativeInt),
  sources: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      result: Schema.Literals(["ok", "failed", "cancelled", "not_reached", "superseded"]),
    }),
  ),
});
export type BoardRefreshStatus = typeof BoardRefreshStatus.Type;

export class BoardRefreshError extends Schema.TaggedError<BoardRefreshError>()(
  "BoardRefreshError",
  { reason: Schema.Literals(["unregistered", "job_unavailable", "invalid_response"]) },
) {}

const GitHubRepository = Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/));

const GitHubSourceIdentity = Schema.Struct({
  kind: Schema.Literal("github"),
  id: GitHubRepository,
});
const T3SourceIdentity = Schema.Struct({ kind: Schema.Literal("t3"), id: ProjectId });
const BoardSourceIdentity = Schema.Union([GitHubSourceIdentity, T3SourceIdentity]);

const BoardSource = Schema.Union([
  Schema.Struct({
    ...GitHubSourceIdentity.fields,
    name: Schema.String,
    result: Schema.optionalKey(Schema.String),
    last_success: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
  Schema.Struct({
    ...T3SourceIdentity.fields,
    name: Schema.String,
    result: Schema.optionalKey(Schema.String),
    last_success: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
]);

const BoardProjectRef = Schema.Struct({
  id: Schema.NullOr(ProjectId),
  name: Schema.String,
});

const BoardMilestone = Schema.Struct({
  label: Schema.String,
  path: TrimmedNonEmptyString,
});

const BoardReadiness = Schema.Struct({
  state: Schema.String,
  gaps: Schema.Array(Schema.String),
  head: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  inputs: Schema.optionalKey(
    Schema.Struct({
      draft: Schema.optionalKey(Schema.Boolean),
      mergeable: Schema.optionalKey(Schema.NullOr(Schema.String)),
      checks: Schema.optionalKey(
        Schema.Struct({
          failing: Schema.Array(Schema.String),
          running: Schema.Array(Schema.String),
          stale: Schema.Array(Schema.String),
          passing: NonNegativeInt,
        }),
      ),
    }),
  ),
});

const BoardLead = Schema.Struct({
  title: Schema.String,
  label: Schema.optionalKey(Schema.NullOr(Schema.String)),
  environment: Schema.NullOr(EnvironmentId),
  thread: Schema.NullOr(ThreadId),
  external: Schema.Boolean,
});

const BoardRow = Schema.Struct({
  id: TrimmedNonEmptyString,
  action: Schema.optionalKey(Schema.NullOr(Schema.String)),
  since: Schema.optionalKey(Schema.NullOr(Schema.DateTimeUtcFromString)),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  project: Schema.optionalKey(Schema.NullOr(BoardProjectRef)),
  ask: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        text: Schema.String,
        at: Schema.optionalKey(Schema.NullOr(Schema.DateTimeUtcFromString)),
      }),
    ),
  ),
  reported: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        state: Schema.String,
        note: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  review: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        sha: Schema.NullOr(TrimmedNonEmptyString),
        after: Schema.Array(
          Schema.Union([
            TrimmedNonEmptyString,
            Schema.Struct({ sha: TrimmedNonEmptyString, headline: Schema.String }),
          ]),
        ),
      }),
    ),
  ),
  decision: Schema.String,
  reason: Schema.String,
  who_acts_next: Schema.Literals(["you", "lead", "chief", "ci", "pr", "none"]),
  blocker: Schema.NullOr(
    Schema.Struct({
      text: Schema.String,
      ends_when: Schema.NullOr(Schema.String),
      row: Schema.NullOr(TrimmedNonEmptyString),
    }),
  ),
  lead: Schema.NullOr(BoardLead),
  pr: Schema.NullOr(
    Schema.Struct({
      repository: GitHubRepository,
      number: PositiveInt,
      title: Schema.String,
      head: Schema.NullOr(TrimmedNonEmptyString),
    }),
  ),
  stack: Schema.Array(TrimmedNonEmptyString),
  folded_under: Schema.NullOr(TrimmedNonEmptyString),
  notes: Schema.Array(Schema.String),
  depends_on: Schema.Array(BoardSourceIdentity),
  stale: Schema.Array(BoardSourceIdentity),
});

/** The display fields of the Chief Board's published schema v1. */
export const BoardPublishedView = Schema.Struct({
  schema: Schema.Literal(1),
  lineage: TrimmedNonEmptyString,
  host: Schema.NullOr(Schema.Struct({ environment: EnvironmentId })),
  generation: NonNegativeInt,
  written: Schema.DateTimeUtcFromString,
  sources: Schema.Array(BoardSource),
  hidden: Schema.Array(
    Schema.Struct({
      lead: BoardLead,
      until: Schema.DateTimeUtcFromString,
      rows: Schema.Array(TrimmedNonEmptyString),
      items: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: TrimmedNonEmptyString,
            project: Schema.optionalKey(Schema.NullOr(BoardProjectRef)),
          }),
        ),
      ),
    }),
  ),
  milestones: Schema.optionalKey(Schema.Array(BoardMilestone)),
  projects: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: ProjectId,
        name: Schema.String,
        state: Schema.String,
        milestone: Schema.NullOr(TrimmedNonEmptyString),
        prs: Schema.Array(TrimmedNonEmptyString),
        lead: Schema.NullOr(
          Schema.Struct({
            thread: Schema.NullOr(ThreadId),
            title: Schema.String,
            label: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
        last_message: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  readiness: Schema.optionalKey(Schema.Record(Schema.String, BoardReadiness)),
  sections: Schema.Struct({
    move: Schema.Array(BoardRow),
    stuck: Schema.Array(BoardRow),
    working: Schema.Array(BoardRow),
    waiting: Schema.Array(BoardRow),
    closed: Schema.Array(BoardRow),
  }),
});
export type BoardPublishedView = typeof BoardPublishedView.Type;

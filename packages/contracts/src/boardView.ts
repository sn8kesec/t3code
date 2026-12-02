import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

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
    last_success: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
  Schema.Struct({
    ...T3SourceIdentity.fields,
    name: Schema.String,
    last_success: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
]);

const BoardLead = Schema.Struct({
  title: Schema.String,
  environment: Schema.NullOr(EnvironmentId),
  thread: Schema.NullOr(ThreadId),
  external: Schema.Boolean,
});

const BoardRow = Schema.Struct({
  id: TrimmedNonEmptyString,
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
    }),
  ),
  sections: Schema.Struct({
    move: Schema.Array(BoardRow),
    stuck: Schema.Array(BoardRow),
    working: Schema.Array(BoardRow),
    waiting: Schema.Array(BoardRow),
    closed: Schema.Array(BoardRow),
  }),
});
export type BoardPublishedView = typeof BoardPublishedView.Type;

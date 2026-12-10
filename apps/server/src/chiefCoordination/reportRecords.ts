// What the outbox rows of a project report hold. The route CLI and the report service both read them.
import {
  ChiefInboxStoredReport,
  NonNegativeInt,
  ProjectId,
  ProjectReport,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** A `report-supervisor` row: the report, and the route mode it was submitted under. */
export const SupervisorReport = Schema.Struct({
  ...ProjectReport.fields,
  mode: Schema.Literals(["shadow", "live"]),
});

/** A `report-chief` row. `senderThreadId` is null when the host wrote the text. */
export const ChiefDelivery = Schema.Struct({
  ...ChiefInboxStoredReport.fields,
  kind: Schema.optionalKey(ProjectReport.fields.kind),
  senderThreadId: Schema.NullOr(ThreadId),
  text: ProjectReport.fields.text,
});
export type ChiefDelivery = typeof ChiefDelivery.Type;

/** A `proposal` row: what Supervisor would have done on a shadow route. */
export const SupervisorProposal = Schema.Struct({
  projectId: ProjectId,
  operation: Schema.Literals(["escalate", "nudge"]),
  reason: Schema.String,
  reportId: Schema.optionalKey(Schema.String),
  relatedReportId: Schema.optionalKey(Schema.String),
  interventionId: Schema.optionalKey(Schema.String),
  proposedAtMs: NonNegativeInt,
});
export type SupervisorProposal = typeof SupervisorProposal.Type;

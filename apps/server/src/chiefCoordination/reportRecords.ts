// What the outbox rows of a project report hold. The route CLI and the report service both read them.
import {
  ChiefInboxStoredReport,
  NonNegativeInt,
  ProjectId,
  ProjectReport,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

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

const encodeDelivery = Schema.encodeEffect(Schema.fromJsonString(ChiefDelivery));

/**
 * Queues a report for Chief, from the server or the route CLI. Outbox rows are never deleted and
 * the key has no mode or principal, so a report already queued or sent is left as it is.
 */
export const insertChiefReport = Effect.fn("insertChiefReport")(function* (
  sql: SqlClient.SqlClient,
  delivery: ChiefDelivery,
  state: "pending" | "covered" = "pending",
) {
  const now = yield* Clock.currentTimeMillis;
  const environmentId = delivery.originEnvironmentId;
  yield* sql`
    INSERT OR IGNORE INTO chief_coordination_outbox (
      origin_environment_id, request_id, destination_environment_id, destination_key,
      kind, payload_json, created_at_ms, available_at_ms, delivered_at_ms
    ) VALUES (
      ${environmentId}, ${delivery.reportId}, ${environmentId}, 'chief', 'report-chief',
      ${yield* encodeDelivery(delivery)}, ${now}, ${now}, ${state === "covered" ? now : null}
    )
  `;
});

/** A lead's stored report, forwarded to Chief by Supervisor or the host. */
export const deliveryOfReport = (
  report: typeof SupervisorReport.Type,
  forwardedBy: ChiefDelivery["forwardedBy"],
  reason: ChiefDelivery["reason"],
): ChiefDelivery => ({
  originEnvironmentId: report.originEnvironmentId,
  reportId: report.reportId,
  projectId: report.projectId,
  leadThreadId: report.leadThreadId,
  senderThreadId: report.leadThreadId,
  flag: report.flag,
  forwardedBy,
  reason,
  text: report.text,
  ...(report.pullRequest === undefined ? {} : { pullRequest: report.pullRequest }),
});

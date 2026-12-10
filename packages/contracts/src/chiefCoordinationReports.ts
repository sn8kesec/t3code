import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";
import {
  ChiefInboxTextLimit,
  ProjectReportFlag,
  ProjectReportPullRequest,
  SupervisorEscalationReason,
} from "./chiefInbox.ts";

export const ProjectRouteStatus = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  leadThreadId: Schema.NullOr(ThreadId),
  mode: Schema.Literals(["absent", "shadow", "live"]),
  health: Schema.Literals(["healthy", "degraded"]),
  reason: Schema.NullOr(
    Schema.Literals([
      "disabled",
      "environment-changed",
      "lead-changed",
      "lead-unavailable",
      "principal-unavailable",
      "supervisor-degraded",
    ]),
  ),
  chaseOwner: Schema.Literals(["chief", "supervisor"]),
  pendingReservations: NonNegativeInt,
  undeliverableAlerts: NonNegativeInt,
  lastSweepAt: Schema.NullOr(IsoDateTime),
});
export type ProjectRouteStatus = typeof ProjectRouteStatus.Type;

export const ProjectRouteResult = Schema.Struct({ routes: Schema.Array(ProjectRouteStatus) });

export const ProjectReportKind = Schema.Literals(["progress", "outcome", "decision", "assignment"]);

const reportContent = {
  kind: ProjectReportKind,
  flag: ProjectReportFlag,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(ChiefInboxTextLimit)),
  pullRequest: Schema.optionalKey(ProjectReportPullRequest),
};

export const ProjectReportInput = Schema.Struct({
  clientRequestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
    description: "Your ID for this report. Reuse it only to retry the same report.",
  }),
  ...reportContent,
});
export type ProjectReportInput = typeof ProjectReportInput.Type;

export const ProjectReport = Schema.Struct({
  originEnvironmentId: EnvironmentId,
  reportId: Schema.String,
  projectId: ProjectId,
  leadThreadId: ThreadId,
  ...reportContent,
  submittedAtMs: NonNegativeInt,
});
export type ProjectReport = typeof ProjectReport.Type;

export const ProjectReportReceipt = Schema.Struct({
  reportId: Schema.String,
  state: Schema.Literals(["queued", "posted"]),
});
export type ProjectReportReceipt = typeof ProjectReportReceipt.Type;

export const SUPERVISOR_ROUTE = "/api/chief-coordination/supervisor";

export const SupervisorNudgeReason = Schema.Literals(["status", "clarify", "closeout-reminder"]);

const reportId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512));

/** Everything the Supervisor service may ask. Every field is an ID or a closed literal. */
export const SupervisorRequest = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("sweep"),
    waitSeconds: NonNegativeInt.check(Schema.isLessThanOrEqualTo(50)),
  }),
  Schema.Struct({ operation: Schema.Literals(["accept", "close"]), reportId }),
  Schema.Struct({
    operation: Schema.Literal("escalate"),
    reportId: Schema.optionalKey(reportId),
    interventionId: Schema.optionalKey(reportId),
    reason: SupervisorEscalationReason,
    relatedReportId: Schema.optionalKey(reportId),
  }),
  Schema.Struct({
    operation: Schema.Literal("propose-nudge"),
    projectId: ProjectId,
    reason: SupervisorNudgeReason,
  }),
  Schema.Struct({ operation: Schema.Literals(["evidence", "route"]), projectId: ProjectId }),
]);
export type SupervisorRequest = typeof SupervisorRequest.Type;

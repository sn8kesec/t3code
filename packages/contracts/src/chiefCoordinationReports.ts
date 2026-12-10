import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";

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

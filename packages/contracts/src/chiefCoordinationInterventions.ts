import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";

export const SupervisorReservation = Schema.Struct({
  interventionId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  environmentId: EnvironmentId,
  projectId: ProjectId,
  leadThreadId: ThreadId,
  expiresAtMs: NonNegativeInt,
});
export type SupervisorReservation = typeof SupervisorReservation.Type;

export const SUPERVISOR_PEER_INTERVENTION_ROUTE =
  "/api/links/chief-coordination/supervisor-intervention";

export const SupervisorPeerInterventionRequest = Schema.Struct({
  operation: Schema.Literals(["stage", "accept", "cancel-expired"]),
  reservation: SupervisorReservation,
  // Read by `stage` only. It stays outside the reservation so that payload does not change.
  aboutReportId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
});
export type SupervisorPeerInterventionRequest = typeof SupervisorPeerInterventionRequest.Type;

export const SupervisorInterventionStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("pending") }),
  Schema.Struct({ state: Schema.Literal("cancelled") }),
  Schema.Struct({ state: Schema.Literal("accepted"), acceptedAtMs: NonNegativeInt }),
]);
export type SupervisorInterventionStatus = typeof SupervisorInterventionStatus.Type;

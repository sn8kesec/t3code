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

export const SupervisorInterventionStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("pending") }),
  Schema.Struct({ state: Schema.Literal("cancelled") }),
  Schema.Struct({ state: Schema.Literal("accepted"), acceptedAtMs: NonNegativeInt }),
]);
export type SupervisorInterventionStatus = typeof SupervisorInterventionStatus.Type;

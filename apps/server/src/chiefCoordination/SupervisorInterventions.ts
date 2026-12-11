import {
  type EnvironmentId,
  SupervisorInterventionStatus,
  SupervisorReservation,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

const ReservationJson = Schema.fromJsonString(SupervisorReservation);
const encodeReservation = Schema.encodeEffect(ReservationJson);
const decodeReservation = Schema.decodeUnknownEffect(SupervisorReservation);
const decodeStatus = Schema.decodeUnknownEffect(SupervisorInterventionStatus);

class SupervisorInterventionError extends Schema.TaggedError<
  SupervisorInterventionError,
  { readonly brand: unique symbol }
>()("SupervisorInterventionError", {
  reason: Schema.Literals([
    "disabled",
    "wrong-host",
    "conflict",
    "not-expired",
    "not-staged",
    "destination-unavailable",
  ]),
}) {}

export class SupervisorNudgeAdmission extends Context.Service<
  SupervisorNudgeAdmission,
  {
    // Admission must persist the local thread event in the same SQL transaction.
    readonly admit: (reservation: SupervisorReservation) => Effect.Effect<void, SqlError.SqlError>;
  }
>()("t3/chiefCoordination/SupervisorInterventions/SupervisorNudgeAdmission") {}

const NUDGE_KIND = "supervisor-nudge";

const make = Effect.fn("SupervisorInterventions.make")(function* (host: {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const admission = yield* SupervisorNudgeAdmission;

  const validate = Effect.fn("SupervisorInterventions.validate")(function* (
    input: SupervisorReservation,
  ) {
    const reservation = yield* decodeReservation(input);
    if (reservation.environmentId !== host.environmentId) {
      return yield* new SupervisorInterventionError({ reason: "wrong-host" });
    }
    return yield* encodeReservation(reservation);
  });

  const read = Effect.fn("SupervisorInterventions.read")(function* (
    reservation: SupervisorReservation,
    encoded: string,
  ) {
    const [row] = yield* sql<{
      state: string;
      accepted_at_ms: number | null;
      reservation_json: string;
    }>`
      SELECT state, accepted_at_ms, reservation_json FROM chief_coordination_interventions
      WHERE environment_id = ${host.environmentId} AND intervention_id = ${reservation.interventionId}
    `;
    if (row === undefined) return null;
    if (row.reservation_json !== encoded) {
      return yield* new SupervisorInterventionError({ reason: "conflict" });
    }
    return yield* decodeStatus(
      row.state === "accepted"
        ? { state: row.state, acceptedAtMs: row.accepted_at_ms }
        : { state: row.state },
    );
  });

  const insert = Effect.fn("SupervisorInterventions.insert")(function* (
    reservation: SupervisorReservation,
    encoded: string,
    state: "pending" | "cancelled",
  ) {
    yield* sql`
      INSERT INTO chief_coordination_interventions
        (environment_id, intervention_id, reservation_json, expires_at_ms, state)
      VALUES (${host.environmentId}, ${reservation.interventionId}, ${encoded}, ${reservation.expiresAtMs}, ${state})
    `;
  });

  const changeOutbox = Effect.fn("SupervisorInterventions.changeOutbox")(function* (
    reservation: SupervisorReservation,
    state: "accepted" | "cancelled",
    now: number,
  ) {
    return yield* sql`
      UPDATE chief_coordination_outbox
      SET ${state === "accepted" ? sql`delivered_at_ms = ${now}` : sql`cancelled_at_ms = ${now}`}
      WHERE origin_environment_id = ${host.environmentId}
        AND destination_environment_id = ${host.environmentId}
        AND request_id = ${reservation.interventionId}
        AND destination_key = ${reservation.leadThreadId} AND kind = ${NUDGE_KIND}
    `;
  });

  const cancel = Effect.fn("SupervisorInterventions.cancel")(function* (
    reservation: SupervisorReservation,
    encoded: string,
    previous: SupervisorInterventionStatus | null,
    now: number,
  ) {
    if (previous === null) {
      yield* insert(reservation, encoded, "cancelled");
    } else {
      yield* sql`
        UPDATE chief_coordination_interventions SET state = 'cancelled'
        WHERE environment_id = ${host.environmentId} AND intervention_id = ${reservation.interventionId}
      `;
      yield* changeOutbox(reservation, "cancelled", now);
    }
    return { state: "cancelled" } satisfies SupervisorInterventionStatus;
  });

  const requireDestination = Effect.fn("SupervisorInterventions.requireDestination")(function* (
    reservation: SupervisorReservation,
  ) {
    const [destination] = yield* sql`
        SELECT 1 FROM chief_coordination_enrollments AS enrolled
        JOIN project_leads AS binding ON binding.project_id = enrolled.project_id
        JOIN orchestration_v2_projection_threads AS lead ON lead.thread_id = binding.lead_thread_id
        WHERE enrolled.project_id = ${reservation.projectId} AND enrolled.enabled = 1
          AND binding.state = 'bound' AND lead.thread_id = ${reservation.leadThreadId}
          AND lead.project_id = enrolled.project_id
          AND lead.archived_at IS NULL AND lead.deleted_at IS NULL
          AND json_extract(lead.payload_json, '$.linkOrigin') IS NULL
      `;
    if (destination === undefined) {
      return yield* new SupervisorInterventionError({ reason: "destination-unavailable" });
    }
  });

  const stage = Effect.fn("SupervisorInterventions.stage")(function* (
    reservation: SupervisorReservation,
  ) {
    if (!host.enabled) return yield* new SupervisorInterventionError({ reason: "disabled" });
    const encoded = yield* validate(reservation);
    const previous = yield* read(reservation, encoded);
    if (previous !== null && previous.state !== "pending") return previous;
    const now = yield* Clock.currentTimeMillis;
    if (now >= reservation.expiresAtMs) return yield* cancel(reservation, encoded, previous, now);
    if (previous !== null) return previous;

    yield* requireDestination(reservation);
    yield* insert(reservation, encoded, "pending");
    yield* sql`
        INSERT INTO chief_coordination_outbox (
          origin_environment_id, request_id, destination_environment_id, destination_key,
          kind, payload_json, created_at_ms, available_at_ms
        ) VALUES (
          ${host.environmentId}, ${reservation.interventionId}, ${host.environmentId},
          ${reservation.leadThreadId}, ${NUDGE_KIND}, ${encoded}, ${now}, ${now}
        )
      `;
    return { state: "pending" } satisfies SupervisorInterventionStatus;
  }, sql.withTransaction);

  const cancelExpired = Effect.fn("SupervisorInterventions.cancelExpired")(function* (
    reservation: SupervisorReservation,
  ) {
    const encoded = yield* validate(reservation);
    const previous = yield* read(reservation, encoded);
    if (previous !== null && previous.state !== "pending") return previous;
    const now = yield* Clock.currentTimeMillis;
    if (now < reservation.expiresAtMs) {
      return yield* new SupervisorInterventionError({ reason: "not-expired" });
    }
    return yield* cancel(reservation, encoded, previous, now);
  }, sql.withTransaction);

  const accept = Effect.fn("SupervisorInterventions.accept")(function* (
    reservation: SupervisorReservation,
  ) {
    const encoded = yield* validate(reservation);
    const previous = yield* read(reservation, encoded);
    if (previous === null) return yield* new SupervisorInterventionError({ reason: "not-staged" });
    if (previous.state !== "pending") return previous;

    const now = yield* Clock.currentTimeMillis;
    if (now >= reservation.expiresAtMs) return yield* cancel(reservation, encoded, previous, now);
    if (!host.enabled) return yield* new SupervisorInterventionError({ reason: "disabled" });
    yield* requireDestination(reservation);

    yield* admission.admit(reservation);
    yield* sql`
        UPDATE chief_coordination_interventions SET state = 'accepted', accepted_at_ms = ${now}
        WHERE environment_id = ${host.environmentId} AND intervention_id = ${reservation.interventionId}
      `;
    yield* changeOutbox(reservation, "accepted", now);
    return { state: "accepted", acceptedAtMs: now } satisfies SupervisorInterventionStatus;
  }, sql.withTransaction);

  return { stage, cancelExpired, accept };
});

export class SupervisorInterventions extends Context.Service<
  SupervisorInterventions,
  Effect.Success<ReturnType<typeof make>>
>()("t3/chiefCoordination/SupervisorInterventions") {}

export const layer = (host: { readonly environmentId: EnvironmentId; readonly enabled: boolean }) =>
  Layer.effect(SupervisorInterventions, make(host));

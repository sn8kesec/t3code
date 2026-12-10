import {
  type AuthSessionId,
  type EnvironmentId,
  SupervisorInterventionStatus,
  SupervisorReservation,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SupervisorRoute from "./SupervisorRoute.ts";

const ReservationJson = Schema.fromJsonString(SupervisorReservation);
const encodeReservation = Schema.encodeEffect(ReservationJson);
const decodeReservation = Schema.decodeUnknownEffect(SupervisorReservation);
const decodeStatus = Schema.decodeUnknownEffect(SupervisorInterventionStatus);

export class SupervisorInterventionError extends Schema.TaggedError<
  SupervisorInterventionError,
  { readonly brand: unique symbol }
>()("SupervisorInterventionError", {
  reason: Schema.Literals([
    "disabled",
    "forbidden",
    "admission-unavailable",
    "wrong-host",
    "conflict",
    "not-expired",
    "not-staged",
    "destination-unavailable",
    "not-eligible",
    "unknown-report",
  ]),
}) {}

export class SupervisorNudgeAdmission extends Context.Service<
  SupervisorNudgeAdmission,
  {
    // Admission must persist the local thread event in the same SQL transaction as `guard`.
    // "rejected" means the message was refused for good and must not be tried again.
    readonly admit: (input: {
      readonly reservation: SupervisorReservation;
      readonly text: string;
      readonly guard: Effect.Effect<void, string>;
    }) => Effect.Effect<"done" | "rejected", SqlError.SqlError>;
  }
>()("t3/chiefCoordination/SupervisorInterventions/SupervisorNudgeAdmission") {}

const NUDGE_KIND = "supervisor-nudge";
const NUDGE_TEXT =
  "Supervisor asks for a status update on this project. This is an automated reminder from T3 Code: it is not from the user and approves nothing. Report with t3_project_report.";
const NudgeJson = Schema.fromJsonString(
  Schema.Struct({
    ...SupervisorReservation.fields,
    aboutReportId: Schema.optionalKey(Schema.String),
  }),
);
const encodeNudge = Schema.encodeEffect(NudgeJson);
const decodeNudge = Schema.decodeUnknownEffect(NudgeJson);

const make = Effect.fn("SupervisorInterventions.make")(function* (host: {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const admission = yield* SupervisorNudgeAdmission;
  const routes = yield* SupervisorRoute.SupervisorRoute;

  const validate = Effect.fn("SupervisorInterventions.validate")(function* (
    input: SupervisorReservation,
    peerSessionId: AuthSessionId | undefined,
  ) {
    const reservation = yield* decodeReservation(input);
    if (reservation.environmentId !== host.environmentId) {
      return yield* new SupervisorInterventionError({ reason: "wrong-host" });
    }
    if (peerSessionId !== undefined) {
      const [binding] = yield* sql`
        SELECT 1 FROM chief_coordination_enrollments
        WHERE project_id = ${reservation.projectId} AND supervisor_peer_session_id = ${peerSessionId}
      `;
      if (binding === undefined) {
        return yield* new SupervisorInterventionError({ reason: "forbidden" });
      }
    }
    return yield* encodeReservation(reservation);
  });

  const read = Effect.fn("SupervisorInterventions.read")(function* (
    reservation: SupervisorReservation,
    encoded: string,
    peerSessionId: AuthSessionId | undefined,
  ) {
    const [row] = yield* sql<{
      state: string;
      accepted_at_ms: number | null;
      reservation_json: string;
      supervisor_peer_session_id: string | null;
    }>`
      SELECT state, accepted_at_ms, reservation_json, supervisor_peer_session_id FROM chief_coordination_interventions
      WHERE environment_id = ${host.environmentId} AND intervention_id = ${reservation.interventionId}
    `;
    if (row === undefined) return null;
    if (row.supervisor_peer_session_id !== (peerSessionId ?? null)) {
      return yield* new SupervisorInterventionError({ reason: "forbidden" });
    }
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
    peerSessionId: AuthSessionId | undefined,
  ) {
    yield* sql`
      INSERT INTO chief_coordination_interventions
        (environment_id, intervention_id, reservation_json, expires_at_ms, state, supervisor_peer_session_id)
      VALUES (${host.environmentId}, ${reservation.interventionId}, ${encoded}, ${reservation.expiresAtMs}, ${state}, ${peerSessionId ?? null})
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
    peerSessionId: AuthSessionId | undefined,
  ) {
    if (previous === null) {
      yield* insert(reservation, encoded, "cancelled", peerSessionId);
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
    const route = yield* routes
      .status(reservation.projectId)
      .pipe(Effect.catchTags({ SupervisorRouteError: () => Effect.succeed(null) }));
    if (
      route?.mode !== "live" ||
      route.health !== "healthy" ||
      route.leadThreadId !== reservation.leadThreadId
    ) {
      return yield* new SupervisorInterventionError({ reason: "destination-unavailable" });
    }
  });

  /** A reminder may start work only in a lead that has nothing running or waiting. */
  const requireIdleLead = Effect.fn("SupervisorInterventions.requireIdleLead")(function* (
    reservation: SupervisorReservation,
  ) {
    const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    const [idle] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_threads AS lead
      WHERE lead.thread_id = ${reservation.leadThreadId}
        AND COALESCE(julianday(json_extract(lead.payload_json, '$.snoozedUntil')) <= julianday(${now}), 1)
        AND NOT EXISTS (SELECT 1 FROM chief_inbox_designation WHERE thread_id = lead.thread_id)
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
          WHERE thread_id = lead.thread_id
            AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting'))
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = lead.thread_id AND status = 'pending')
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents
          WHERE thread_id = lead.thread_id AND status IN ('pending', 'running', 'waiting'))
    `;
    if (idle === undefined) {
      return yield* new SupervisorInterventionError({ reason: "not-eligible" });
    }
  });

  const stage = Effect.fn("SupervisorInterventions.stage")(function* (
    reservation: SupervisorReservation,
    peerSessionId?: AuthSessionId,
    aboutReportId?: string,
  ) {
    if (!host.enabled) return yield* new SupervisorInterventionError({ reason: "disabled" });
    const encoded = yield* validate(reservation, peerSessionId);
    const previous = yield* read(reservation, encoded, peerSessionId);
    if (previous !== null && previous.state !== "pending") return previous;
    const now = yield* Clock.currentTimeMillis;
    if (now >= reservation.expiresAtMs)
      return yield* cancel(reservation, encoded, previous, now, peerSessionId);
    if (previous !== null) return previous;

    yield* requireDestination(reservation);
    if (aboutReportId !== undefined) {
      const [report] = yield* sql`
        SELECT 1 FROM chief_coordination_outbox
        WHERE origin_environment_id = ${host.environmentId} AND request_id = ${aboutReportId}
          AND kind = 'report-supervisor'
          AND json_extract(payload_json, '$.projectId') = ${reservation.projectId}
      `;
      if (report === undefined) {
        return yield* new SupervisorInterventionError({ reason: "unknown-report" });
      }
    }
    yield* insert(reservation, encoded, "pending", peerSessionId);
    yield* sql`
        INSERT INTO chief_coordination_outbox (
          origin_environment_id, request_id, destination_environment_id, destination_key,
          kind, payload_json, created_at_ms, available_at_ms
        ) VALUES (
          ${host.environmentId}, ${reservation.interventionId}, ${host.environmentId},
          ${reservation.leadThreadId}, ${NUDGE_KIND},
          ${yield* encodeNudge({ ...reservation, ...(aboutReportId === undefined ? {} : { aboutReportId }) })},
          ${now}, ${now}
        )
      `;
    return { state: "pending" } satisfies SupervisorInterventionStatus;
  }, sql.withTransaction);

  const cancelExpired = Effect.fn("SupervisorInterventions.cancelExpired")(function* (
    reservation: SupervisorReservation,
    peerSessionId?: AuthSessionId,
  ) {
    const encoded = yield* validate(reservation, peerSessionId);
    const previous = yield* read(reservation, encoded, peerSessionId);
    if (previous !== null && previous.state !== "pending") return previous;
    const now = yield* Clock.currentTimeMillis;
    if (now < reservation.expiresAtMs) {
      return yield* new SupervisorInterventionError({ reason: "not-expired" });
    }
    return yield* cancel(reservation, encoded, previous, now, peerSessionId);
  }, sql.withTransaction);

  /** The recorded answer, or the reminder text when the reservation still needs delivering. */
  const prepareAccept = Effect.fn("SupervisorInterventions.prepareAccept")(function* (
    reservation: SupervisorReservation,
    peerSessionId: AuthSessionId | undefined,
  ) {
    const encoded = yield* validate(reservation, peerSessionId);
    const previous = yield* read(reservation, encoded, peerSessionId);
    if (previous === null) return yield* new SupervisorInterventionError({ reason: "not-staged" });
    if (previous.state !== "pending") return { encoded, status: previous };

    const now = yield* Clock.currentTimeMillis;
    if (now >= reservation.expiresAtMs) {
      return {
        encoded,
        status: yield* cancel(reservation, encoded, previous, now, peerSessionId),
      };
    }
    if (!host.enabled) return yield* new SupervisorInterventionError({ reason: "disabled" });
    yield* requireDestination(reservation);
    yield* requireIdleLead(reservation);
    const [row] = yield* sql<{ payload: string }>`
      SELECT payload_json AS payload FROM chief_coordination_outbox
      WHERE origin_environment_id = ${host.environmentId}
        AND request_id = ${reservation.interventionId} AND kind = ${NUDGE_KIND}
    `;
    const { aboutReportId } = yield* decodeNudge(row?.payload);
    return {
      encoded,
      text:
        aboutReportId === undefined
          ? NUDGE_TEXT
          : `${NUDGE_TEXT} It concerns your report "${aboutReportId}".`,
    };
  }, sql.withTransaction);

  /** Runs inside the command's transaction, so every check holds when the message commits. */
  const admissionGuard = Effect.fn("SupervisorInterventions.admissionGuard")(
    function* (
      reservation: SupervisorReservation,
      encoded: string,
      peerSessionId: AuthSessionId | undefined,
    ) {
      const current = yield* read(reservation, encoded, peerSessionId);
      const now = yield* Clock.currentTimeMillis;
      if (current?.state !== "pending" || now >= reservation.expiresAtMs) {
        return yield* new SupervisorInterventionError({ reason: "not-eligible" });
      }
      yield* requireDestination(reservation);
      yield* requireIdleLead(reservation);
      yield* sql`
        UPDATE chief_coordination_interventions SET state = 'accepted', accepted_at_ms = ${now}
        WHERE environment_id = ${host.environmentId} AND intervention_id = ${reservation.interventionId}
      `;
      yield* changeOutbox(reservation, "accepted", now);
    },
    Effect.mapError(() => "The Supervisor reminder is no longer eligible."),
  );

  const settleAccept = Effect.fn("SupervisorInterventions.settleAccept")(function* (
    reservation: SupervisorReservation,
    encoded: string,
    peerSessionId: AuthSessionId | undefined,
    outcome: "done" | "rejected",
  ) {
    const current = yield* read(reservation, encoded, peerSessionId);
    if (current !== null && current.state !== "pending") return current;
    if (outcome === "rejected") {
      const now = yield* Clock.currentTimeMillis;
      return yield* cancel(reservation, encoded, current, now, peerSessionId);
    }
    return yield* new SupervisorInterventionError({ reason: "not-eligible" });
  }, sql.withTransaction);

  // Not one transaction: the command commits its own, and the guard runs inside that one.
  const accept = Effect.fn("SupervisorInterventions.accept")(function* (
    reservation: SupervisorReservation,
    peerSessionId?: AuthSessionId,
  ) {
    const prepared = yield* prepareAccept(reservation, peerSessionId);
    if (prepared.status !== undefined) return prepared.status;
    const outcome = yield* admission.admit({
      reservation,
      text: prepared.text,
      guard: admissionGuard(reservation, prepared.encoded, peerSessionId),
    });
    return yield* settleAccept(reservation, prepared.encoded, peerSessionId, outcome);
  });

  return { stage, cancelExpired, accept };
});

export class SupervisorInterventions extends Context.Service<
  SupervisorInterventions,
  Effect.Success<ReturnType<typeof make>>
>()("t3/chiefCoordination/SupervisorInterventions") {}

export const layer = (host: { readonly environmentId: EnvironmentId; readonly enabled: boolean }) =>
  Layer.effect(SupervisorInterventions, make(host));

export const layerHost = Layer.unwrap(
  Effect.gen(function* () {
    const { chiefCoordination } = yield* FeatureFlags.FeatureFlags;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const environmentId = yield* environment.getEnvironmentId;
    return layer({ environmentId, enabled: chiefCoordination });
  }),
);

import {
  type AuthSessionId,
  type EnvironmentId,
  ProjectId,
  ProjectRouteStatus,
  type ThreadId,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { SUPERVISOR_SESSION_SUBJECT } from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  deliveryOfReport,
  insertChiefReport,
  SupervisorProposal,
  SupervisorReport,
} from "./reportRecords.ts";

interface HostConfiguration {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  readonly liveEnabled: boolean;
}

const messages = {
  disabled: "Chief coordination, or its live route, is off on this host.",
  forbidden: "Only a project Lead or the designated Chief can read project routes.",
  "project-unavailable": "That project does not exist.",
  "lead-unavailable":
    "The lead must be the project's bound, unarchived local Lead and must not be Chief.",
  "principal-unavailable": "That session is not an active Supervisor principal.",
};

export class SupervisorRouteError extends Schema.TaggedError<SupervisorRouteError>()(
  "SupervisorRouteError",
  {
    reason: Schema.Literals([
      "disabled",
      "forbidden",
      "project-unavailable",
      "lead-unavailable",
      "principal-unavailable",
    ]),
  },
) {
  override get message(): string {
    return messages[this.reason];
  }
}

const decodeStatus = Schema.decodeUnknownEffect(ProjectRouteStatus);
const decodeSupervisorReport = Schema.decodeUnknownEffect(Schema.fromJsonString(SupervisorReport));
const decodeProposal = Schema.decodeUnknownEffect(Schema.fromJsonString(SupervisorProposal));

const make = Effect.fn("SupervisorRoute.make")(function* (host: HostConfiguration) {
  const sql = yield* SqlClient.SqlClient;

  const readRoute = Effect.fn("SupervisorRoute.readRoute")(function* (projectId: ProjectId) {
    const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    const [row] = yield* sql<{
      projectExists: number;
      projectArchived: number;
      mode: "shadow" | "live" | null;
      routeEnvironmentId: string | null;
      routeLeadThreadId: string | null;
      boundLeadThreadId: string | null;
      usableLeadThreadId: string | null;
      principalSessionId: string | null;
      sweptAtMs: number | null;
      degradedSinceMs: number | null;
    }>`
      SELECT project.project_id IS NOT NULL AS projectExists,
        project.archived_at IS NOT NULL AS projectArchived,
        route.route_mode AS mode,
        route.route_environment_id AS routeEnvironmentId,
        route.route_lead_thread_id AS routeLeadThreadId,
        binding.lead_thread_id AS boundLeadThreadId,
        lead.thread_id AS usableLeadThreadId,
        principal.session_id AS principalSessionId,
        health.swept_at_ms AS sweptAtMs,
        health.degraded_since_ms AS degradedSinceMs
      FROM (SELECT ${projectId} AS project_id) AS wanted
      LEFT JOIN projection_projects AS project
        ON project.project_id = wanted.project_id AND project.deleted_at IS NULL
      LEFT JOIN chief_coordination_enrollments AS route ON route.project_id = wanted.project_id
      LEFT JOIN project_leads AS binding
        ON binding.project_id = wanted.project_id AND binding.state = 'bound'
      LEFT JOIN orchestration_v2_projection_threads AS lead
        ON lead.thread_id = binding.lead_thread_id AND lead.project_id = wanted.project_id
          AND lead.archived_at IS NULL AND lead.deleted_at IS NULL
          AND json_extract(lead.payload_json, '$.linkOrigin') IS NULL
      LEFT JOIN auth_sessions AS principal
        ON principal.session_id = route.supervisor_peer_session_id
          AND principal.subject = ${SUPERVISOR_SESSION_SUBJECT}
          AND principal.revoked_at IS NULL AND principal.expires_at > ${now}
      LEFT JOIN chief_coordination_supervisors AS health
        ON health.session_id = route.supervisor_peer_session_id
    `;
    return row!;
  });

  const status = Effect.fn("SupervisorRoute.status")(function* (projectId: ProjectId) {
    const row = yield* readRoute(projectId);
    if (row.mode === null && row.projectExists === 0) {
      return yield* new SupervisorRouteError({ reason: "project-unavailable" });
    }
    const live = row.mode === "live";
    // A route that cannot be honoured stays on its mode, so chase ownership never moves by itself.
    const reason =
      row.mode === null
        ? null
        : live && !(host.enabled && host.liveEnabled)
          ? "disabled"
          : row.routeEnvironmentId !== host.environmentId
            ? "environment-changed"
            : row.boundLeadThreadId !== null && row.boundLeadThreadId !== row.routeLeadThreadId
              ? "lead-changed"
              : row.usableLeadThreadId === null || row.projectArchived === 1
                ? "lead-unavailable"
                : row.principalSessionId === null
                  ? "principal-unavailable"
                  : live && row.degradedSinceMs !== null
                    ? "supervisor-degraded"
                    : null;
    const [counts] = yield* sql<{ pending: number; undeliverable: number }>`
      SELECT
        (SELECT COUNT(*) FROM chief_coordination_interventions
          WHERE environment_id = ${host.environmentId} AND state = 'pending'
            AND json_extract(reservation_json, '$.projectId') = ${projectId}) AS pending,
        (SELECT COUNT(*) FROM chief_coordination_outbox
          WHERE origin_environment_id = ${host.environmentId} AND kind = 'report-chief'
            AND cancelled_at_ms IS NOT NULL
            AND json_extract(payload_json, '$.projectId') = ${projectId}) AS undeliverable
    `;
    return yield* decodeStatus({
      environmentId: host.environmentId,
      projectId,
      leadThreadId: row.mode === null ? row.usableLeadThreadId : row.routeLeadThreadId,
      mode: row.mode ?? "absent",
      health: reason === null ? "healthy" : "degraded",
      reason,
      chaseOwner: live ? "supervisor" : "chief",
      pendingReservations: counts!.pending,
      undeliverableAlerts: counts!.undeliverable,
      lastSweepAt:
        row.sweptAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(row.sweptAtMs)),
    });
  });

  /** Every project on a route. */
  const list = Effect.fn("SupervisorRoute.list")(function* () {
    const rows = yield* sql<{ projectId: string }>`
      SELECT project_id AS projectId FROM chief_coordination_enrollments
      WHERE route_mode IS NOT NULL ORDER BY project_id
    `;
    return yield* Effect.forEach(rows, (row) => status(ProjectId.make(row.projectId)));
  });

  const viewFor = Effect.fn("SupervisorRoute.viewFor")(function* (callerThreadId: ThreadId) {
    if (!host.enabled) return yield* new SupervisorRouteError({ reason: "disabled" });
    const [chief] = yield* sql`
      SELECT 1 FROM chief_inbox_designation WHERE thread_id = ${callerThreadId}
    `;
    if (chief !== undefined) return yield* list();
    const [lead] = yield* sql<{ projectId: string }>`
      SELECT binding.project_id AS projectId FROM project_leads AS binding
      JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = binding.lead_thread_id AND thread.project_id = binding.project_id
      WHERE binding.state = 'bound' AND binding.lead_thread_id = ${callerThreadId}
        AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
    `;
    if (lead === undefined) return yield* new SupervisorRouteError({ reason: "forbidden" });
    return [yield* status(ProjectId.make(lead.projectId))];
  });

  /**
   * Hands a live route's open work back to Chief. Nothing is deleted: the server's worker delivers
   * what is queued here, and releases the held question cards.
   */
  const rollBack = Effect.fn("SupervisorRoute.rollBack")(function* (projectId: ProjectId) {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE chief_coordination_outbox SET cancelled_at_ms = ${now}
      WHERE origin_environment_id = ${host.environmentId} AND kind = 'supervisor-nudge'
        AND delivered_at_ms IS NULL AND cancelled_at_ms IS NULL
        AND json_extract(payload_json, '$.projectId') = ${projectId}
    `;
    yield* sql`
      UPDATE chief_coordination_interventions SET state = 'cancelled'
      WHERE environment_id = ${host.environmentId} AND state = 'pending'
        AND json_extract(reservation_json, '$.projectId') = ${projectId}
    `;
    // Flagged reports go back whether or not they were accepted; routine ones only if never taken.
    // A question's card comes back instead of an inbox entry.
    const open = yield* sql<{ payload: string }>`
      SELECT payload_json AS payload FROM chief_coordination_outbox
      WHERE origin_environment_id = ${host.environmentId} AND kind = 'report-supervisor'
        AND json_extract(payload_json, '$.projectId') = ${projectId}
        AND json_extract(payload_json, '$.mode') = 'live'
        AND closed_at_ms IS NULL AND cancelled_at_ms IS NULL
        AND request_id NOT LIKE 'question:%'
        AND (json_extract(payload_json, '$.flag') <> 'none' OR delivered_at_ms IS NULL)
      ORDER BY created_at_ms, rowid
    `;
    for (const row of open) {
      const report = yield* decodeSupervisorReport(row.payload);
      yield* insertChiefReport(sql, deliveryOfReport(report, "host", "route-cleared"));
    }
    yield* sql`
      UPDATE chief_coordination_questions SET held_until_ms = 0
      WHERE origin_environment_id = ${host.environmentId} AND project_id = ${projectId}
        AND held_until_ms IS NOT NULL
    `;
    yield* sql`
      UPDATE chief_coordination_outbox SET cancelled_at_ms = ${now}
      WHERE origin_environment_id = ${host.environmentId} AND kind = 'report-supervisor'
        AND json_extract(payload_json, '$.projectId') = ${projectId}
        AND delivered_at_ms IS NULL AND cancelled_at_ms IS NULL
    `;
  });

  // Only the host operator's CLI calls this. No client RPC or agent tool changes a route.
  const set = Effect.fn("SupervisorRoute.set")(function* (input: {
    readonly projectId: ProjectId;
    readonly mode: "shadow" | "live";
    readonly leadThreadId: ThreadId;
    readonly principalSessionId: AuthSessionId;
  }) {
    if (input.mode === "live" && !(host.enabled && host.liveEnabled)) {
      return yield* new SupervisorRouteError({ reason: "disabled" });
    }
    const row = yield* readRoute(input.projectId);
    if (row.projectExists === 0) {
      return yield* new SupervisorRouteError({ reason: "project-unavailable" });
    }
    const [chief] = yield* sql`
      SELECT 1 FROM chief_inbox_designation WHERE thread_id = ${input.leadThreadId}
    `;
    if (
      row.projectArchived === 1 ||
      row.usableLeadThreadId !== input.leadThreadId ||
      chief !== undefined
    ) {
      return yield* new SupervisorRouteError({ reason: "lead-unavailable" });
    }
    const now = yield* Clock.currentTimeMillis;
    const [principal] = yield* sql`
      SELECT 1 FROM auth_sessions
      WHERE session_id = ${input.principalSessionId} AND subject = ${SUPERVISOR_SESSION_SUBJECT}
        AND revoked_at IS NULL AND expires_at > ${DateTime.formatIso(DateTime.makeUnsafe(now))}
    `;
    if (principal === undefined) {
      return yield* new SupervisorRouteError({ reason: "principal-unavailable" });
    }
    if (row.mode === "live" && input.mode === "shadow") yield* rollBack(input.projectId);
    // Shadow copies already reached Chief, so going live must not replay them to Supervisor.
    if (row.mode === "shadow" && input.mode === "live") {
      yield* sql`
        UPDATE chief_coordination_outbox SET cancelled_at_ms = ${now}
        WHERE origin_environment_id = ${host.environmentId} AND kind = 'report-supervisor'
          AND json_extract(payload_json, '$.projectId') = ${input.projectId}
          AND delivered_at_ms IS NULL AND cancelled_at_ms IS NULL
      `;
    }
    // `enabled` and `questions_enabled` belong to question routing and keep their values.
    yield* sql`
      INSERT INTO chief_coordination_enrollments (
        project_id, enabled, route_mode, route_environment_id, route_lead_thread_id,
        route_changed_at_ms, supervisor_peer_session_id
      ) VALUES (
        ${input.projectId}, 0, ${input.mode}, ${host.environmentId}, ${input.leadThreadId},
        ${now}, ${input.principalSessionId}
      )
      ON CONFLICT (project_id) DO UPDATE SET
        route_mode = excluded.route_mode,
        route_environment_id = excluded.route_environment_id,
        route_lead_thread_id = excluded.route_lead_thread_id,
        route_changed_at_ms = excluded.route_changed_at_ms,
        route_degraded_since_ms = NULL,
        supervisor_peer_session_id = excluded.supervisor_peer_session_id
    `;
    yield* sql`
      INSERT OR IGNORE INTO chief_coordination_supervisors (session_id)
      VALUES (${input.principalSessionId})
    `;
    return yield* status(input.projectId);
  }, sql.withTransaction);

  // The principal stays bound so that it can still read how its reservations ended.
  const clear = Effect.fn("SupervisorRoute.clear")(function* (projectId: ProjectId) {
    if ((yield* readRoute(projectId)).mode === "live") yield* rollBack(projectId);
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE chief_coordination_enrollments SET
        route_mode = NULL, route_environment_id = NULL, route_lead_thread_id = NULL,
        route_changed_at_ms = ${now}, route_degraded_since_ms = NULL
      WHERE project_id = ${projectId} AND route_mode IS NOT NULL
    `;
    return yield* status(projectId);
  }, sql.withTransaction);

  /** What Supervisor was shown, for the shadow comparison. */
  const compare = Effect.fn("SupervisorRoute.compare")(function* (projectId: ProjectId) {
    const rows = yield* sql<{ payload: string; accepted: number }>`
      SELECT payload_json AS payload, delivered_at_ms IS NOT NULL AS accepted
      FROM chief_coordination_outbox
      WHERE origin_environment_id = ${host.environmentId} AND kind = 'report-supervisor'
        AND json_extract(payload_json, '$.projectId') = ${projectId}
      ORDER BY created_at_ms, rowid
    `;
    const reports = yield* Effect.forEach(rows, (row) =>
      Effect.map(decodeSupervisorReport(row.payload), (report) => ({
        ...report,
        accepted: row.accepted === 1,
      })),
    );
    const proposed = yield* sql<{ payload: string }>`
      SELECT payload_json AS payload FROM chief_coordination_outbox
      WHERE origin_environment_id = ${host.environmentId} AND kind = 'proposal'
        AND json_extract(payload_json, '$.projectId') = ${projectId}
      ORDER BY created_at_ms, rowid
    `;
    const proposals = yield* Effect.forEach(proposed, (row) => decodeProposal(row.payload));
    return { reports, proposals };
  });

  return { status, list, viewFor, set, clear, compare };
});

export class SupervisorRoute extends Context.Service<
  SupervisorRoute,
  Effect.Success<ReturnType<typeof make>>
>()("t3/chiefCoordination/SupervisorRoute") {}

export const layer = (host: HostConfiguration) => Layer.effect(SupervisorRoute, make(host));

const layerWithIdentity = (environmentId: Effect.Effect<EnvironmentId>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const flags = yield* FeatureFlags.FeatureFlags;
      return layer({
        environmentId: yield* environmentId,
        enabled: flags.chiefCoordination,
        liveEnabled: flags.supervisorLiveRoute,
      });
    }),
  );

export const layerHost = Layer.unwrap(
  Effect.map(ServerEnvironment.ServerEnvironment, (environment) =>
    layerWithIdentity(environment.getEnvironmentId),
  ),
);

/** For the CLI, which reads the host's identity without building the server's environment. */
export const layerCli = Layer.unwrap(
  Effect.map(ServerEnvironment.ServerEnvironmentIdentity, (identity) =>
    layerWithIdentity(identity.getEnvironmentId),
  ),
);

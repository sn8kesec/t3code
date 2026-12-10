import {
  type AuthSessionId,
  ChiefInboxTextLimit,
  type EnvironmentId,
  ProjectId,
  type SupervisorEscalationReason,
  type SupervisorNudgeReason,
  SupervisorReservation,
  ThreadId,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ChiefCoordination from "./ChiefCoordination.ts";
import { deliveryOfReport, SupervisorProposal, SupervisorReport } from "./reportRecords.ts";
import * as SupervisorReports from "./SupervisorReports.ts";
import * as SupervisorRoute from "./SupervisorRoute.ts";

const SWEEP_LIMIT = 50;
const EVIDENCE_LIMIT = 50;
const PROPOSAL_WINDOW_MS = 5 * 60 * 1000;
const QUESTION_PREFIX = "question:";

export class SupervisorOperationError extends Schema.TaggedError<SupervisorOperationError>()(
  "SupervisorOperationError",
  {
    reason: Schema.Literals([
      "disabled",
      "forbidden",
      "invalid-request",
      "not-found",
      "not-live",
      "not-shadow",
      "not-accepted",
      "closed",
      "cancelled",
      "nudge-pending",
    ]),
    /** Where the report stands, when that is why the request conflicts. */
    state: Schema.optionalKey(Schema.Literals(["queued", "accepted", "closed", "cancelled"])),
  },
) {}

const decodeReport = Schema.decodeUnknownEffect(Schema.fromJsonString(SupervisorReport));
const encodeProposal = Schema.encodeEffect(Schema.fromJsonString(SupervisorProposal));
const decodeReservation = Schema.decodeUnknownEffect(Schema.fromJsonString(SupervisorReservation));

const clip = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;

const make = Effect.fn("SupervisorOperations.make")(function* (host: {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const reports = yield* SupervisorReports.SupervisorReports;
  const routes = yield* SupervisorRoute.SupervisorRoute;
  const coordination = yield* ChiefCoordination.ChiefCoordination;
  const { environmentId } = host;

  const requireEnabled = host.enabled
    ? Effect.void
    : Effect.fail(new SupervisorOperationError({ reason: "disabled" }));

  // A cleared route keeps the principal's ID, so that it can still read how its items ended.
  const requireBinding = Effect.fn("SupervisorOperations.requireBinding")(function* (
    principal: AuthSessionId,
    projectId: ProjectId,
    ended = false,
  ) {
    const [bound] = yield* sql`
      SELECT 1 FROM chief_coordination_enrollments
      WHERE project_id = ${projectId} AND supervisor_peer_session_id = ${principal}
        AND (${ended ? 1 : 0} = 1
          OR (route_mode IS NOT NULL AND route_environment_id = ${environmentId}))
    `;
    if (bound === undefined) return yield* new SupervisorOperationError({ reason: "forbidden" });
  });

  const readReport = Effect.fn("SupervisorOperations.readReport")(function* (
    principal: AuthSessionId,
    reportId: string,
  ) {
    const [row] = yield* sql<{
      rowId: number;
      payload: string;
      accepted: number;
      closed: number;
      cancelled: number;
    }>`
      SELECT rowid AS rowId, payload_json AS payload, delivered_at_ms IS NOT NULL AS accepted,
        closed_at_ms IS NOT NULL AS closed, cancelled_at_ms IS NOT NULL AS cancelled
      FROM chief_coordination_outbox
      WHERE origin_environment_id = ${environmentId} AND request_id = ${reportId}
        AND kind = 'report-supervisor'
    `;
    if (row === undefined) return yield* new SupervisorOperationError({ reason: "not-found" });
    const report = yield* decodeReport(row.payload);
    // A closed or cancelled report can only be read: every write below checks again.
    yield* requireBinding(principal, report.projectId, row.closed === 1 || row.cancelled === 1);
    return {
      report,
      rowId: row.rowId,
      accepted: row.accepted === 1,
      closed: row.closed === 1,
      cancelled: row.cancelled === 1,
    };
  });

  const pendingReports = Effect.fn("SupervisorOperations.pendingReports")(function* (
    principal: AuthSessionId,
  ) {
    const rows = yield* sql<{ payload: string; chiefAlerted: number }>`
      SELECT report.payload_json AS payload, (
        json_extract(report.payload_json, '$.mode') = 'shadow' OR EXISTS (
          SELECT 1 FROM chief_coordination_outbox AS chief
          WHERE chief.origin_environment_id = report.origin_environment_id
            AND chief.request_id = report.request_id AND chief.kind = 'report-chief'
            AND chief.cancelled_at_ms IS NULL
        )
      ) AS chiefAlerted
      FROM chief_coordination_outbox AS report
      JOIN chief_coordination_enrollments AS route
        ON route.project_id = json_extract(report.payload_json, '$.projectId')
      WHERE report.kind = 'report-supervisor' AND report.origin_environment_id = ${environmentId}
        AND report.delivered_at_ms IS NULL AND report.cancelled_at_ms IS NULL
        AND report.closed_at_ms IS NULL
        AND route.supervisor_peer_session_id = ${principal} AND route.route_mode IS NOT NULL
        AND route.route_environment_id = ${environmentId}
      ORDER BY report.created_at_ms, report.rowid
      LIMIT ${SWEEP_LIMIT}
    `;
    return yield* Effect.forEach(rows, (row) =>
      Effect.map(decodeReport(row.payload), (report) => ({
        ...report,
        chiefAlerted: row.chiefAlerted === 1,
      })),
    );
  });

  /** A long poll: a flagged report ends the wait, and routine ones ride along when it ends. */
  const sweep = Effect.fn("SupervisorOperations.sweep")(function* (
    principal: AuthSessionId,
    waitSeconds: number,
  ) {
    yield* requireEnabled;
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT INTO chief_coordination_supervisors (session_id, swept_at_ms) VALUES (${principal}, ${now})
      ON CONFLICT (session_id) DO UPDATE SET swept_at_ms = excluded.swept_at_ms
    `;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        // Subscribed before reading, so a report committed in between still wakes this sweep.
        const arrivals = yield* reports.flaggedReports;
        const waiting = yield* pendingReports(principal);
        if (waitSeconds === 0 || waiting.some((report) => report.flag !== "none")) {
          return { reports: waiting };
        }
        yield* PubSub.take(arrivals).pipe(Effect.timeoutOption(Duration.seconds(waitSeconds)));
        return { reports: yield* pendingReports(principal) };
      }),
    );
  });

  const accept = Effect.fn("SupervisorOperations.accept")(function* (
    principal: AuthSessionId,
    reportId: string,
  ) {
    yield* requireEnabled;
    const item = yield* readReport(principal, reportId);
    if (item.closed) {
      return yield* new SupervisorOperationError({ reason: "closed", state: "closed" });
    }
    if (!item.accepted) {
      if (item.cancelled) {
        return yield* new SupervisorOperationError({ reason: "cancelled", state: "cancelled" });
      }
      const now = yield* Clock.currentTimeMillis;
      yield* sql`
        UPDATE chief_coordination_outbox SET delivered_at_ms = ${now} WHERE rowid = ${item.rowId}
      `;
    }
    return { reportId, state: "accepted" as const };
  }, sql.withTransaction);

  const close = Effect.fn("SupervisorOperations.close")(function* (
    principal: AuthSessionId,
    reportId: string,
  ) {
    yield* requireEnabled;
    const item = yield* readReport(principal, reportId);
    if (!item.closed) {
      if (!item.accepted) {
        return yield* new SupervisorOperationError({
          reason: item.cancelled ? "cancelled" : "not-accepted",
          state: item.cancelled ? "cancelled" : "queued",
        });
      }
      const now = yield* Clock.currentTimeMillis;
      yield* sql`
        UPDATE chief_coordination_outbox SET closed_at_ms = ${now} WHERE rowid = ${item.rowId}
      `;
    }
    return { reportId, state: "closed" as const };
  }, sql.withTransaction);

  // Proposals are stored as already delivered, so no worker ever sends one.
  const propose = Effect.fn("SupervisorOperations.propose")(function* (
    key: string,
    proposal: Omit<SupervisorProposal, "proposedAtMs">,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT OR IGNORE INTO chief_coordination_outbox (
        origin_environment_id, request_id, destination_environment_id, destination_key,
        kind, payload_json, created_at_ms, available_at_ms, delivered_at_ms
      ) VALUES (
        ${environmentId}, ${key}, ${environmentId}, 'supervisor', 'proposal',
        ${yield* encodeProposal({ ...proposal, proposedAtMs: now })}, ${now}, ${now}, ${now}
      )
    `;
  });

  const chiefState = Effect.fn("SupervisorOperations.chiefState")(function* (key: string) {
    const [row] = yield* sql<{ delivered: number }>`
      SELECT delivered_at_ms IS NOT NULL AS delivered FROM chief_coordination_outbox
      WHERE origin_environment_id = ${environmentId} AND request_id = ${key}
        AND kind = 'report-chief'
    `;
    return row === undefined
      ? null
      : row.delivered === 1
        ? ("delivered" as const)
        : ("queued" as const);
  });

  const proposed = Effect.fn("SupervisorOperations.proposed")(function* (key: string) {
    const rows = yield* sql`
      SELECT 1 FROM chief_coordination_outbox
      WHERE origin_environment_id = ${environmentId} AND request_id = ${key} AND kind = 'proposal'
    `;
    return rows.length > 0;
  });

  const requireLive = Effect.fn("SupervisorOperations.requireLive")(function* (
    projectId: ProjectId,
  ) {
    const route = yield* routes.status(projectId);
    if (route.mode !== "live") {
      return yield* new SupervisorOperationError({ reason: "not-live" });
    }
  });

  const fromReport = (report: typeof SupervisorReport.Type, reason: SupervisorEscalationReason) =>
    deliveryOfReport(report, "supervisor", reason);

  /** One alert for two reports, whichever order they are named in. */
  const escalateConflict = Effect.fn("SupervisorOperations.escalateConflict")(function* (
    principal: AuthSessionId,
    reason: SupervisorEscalationReason,
    ids: readonly [string, string],
  ) {
    const [lowId, highId] = ids[0] < ids[1] ? ids : [ids[1], ids[0]];
    const key = `conflict:${lowId}:${highId}`;
    const low = yield* readReport(principal, lowId);
    const high = yield* readReport(principal, highId);
    if (yield* proposed(`proposal:${key}`)) return { reportId: key, state: "proposed" as const };
    const shadow = low.report.mode === "shadow" || high.report.mode === "shadow";
    const existing = shadow ? null : yield* chiefState(key);
    if (existing !== null) return { reportId: key, state: existing };
    if (low.closed || high.closed) {
      return yield* new SupervisorOperationError({ reason: "closed", state: "closed" });
    }
    if (shadow) {
      yield* requireBinding(principal, low.report.projectId);
      yield* requireBinding(principal, high.report.projectId);
      yield* propose(`proposal:${key}`, {
        projectId: low.report.projectId,
        operation: "escalate",
        reason,
        reportId: lowId,
        relatedReportId: highId,
      });
      return { reportId: key, state: "proposed" as const };
    }
    yield* requireLive(low.report.projectId);
    yield* requireLive(high.report.projectId);
    const half = Math.floor(ChiefInboxTextLimit / 2) - 200;
    const quote = ({ report }: typeof low) =>
      `Project ${report.projectId} reported:\n${clip(report.text, half)}`;
    yield* reports.queueForChief({
      ...fromReport(low.report, reason),
      reportId: key,
      relatedReportId: highId,
      senderThreadId: null,
      text: `${quote(low)}\n\n${quote(high)}`,
    });
    // Chief has both texts now, so neither report is sent again on its own.
    yield* reports.queueForChief(fromReport(low.report, reason), "covered");
    yield* reports.queueForChief(fromReport(high.report, reason), "covered");
    return { reportId: key, state: "queued" as const };
  });

  const escalateReport = Effect.fn("SupervisorOperations.escalateReport")(function* (
    principal: AuthSessionId,
    reason: SupervisorEscalationReason,
    reportId: string,
  ) {
    const item = yield* readReport(principal, reportId);
    const key = `proposal:${reportId}`;
    const closed = new SupervisorOperationError({ reason: "closed", state: "closed" });
    // A shadow report already reached Chief the ordinary way.
    if (item.report.mode === "shadow") {
      if (yield* proposed(key)) return { reportId, state: "proposed" as const };
      if (item.closed) return yield* closed;
      yield* requireBinding(principal, item.report.projectId);
      yield* propose(key, {
        projectId: item.report.projectId,
        operation: "escalate",
        reason,
        reportId,
      });
      return { reportId, state: "proposed" as const };
    }
    const existing = yield* chiefState(reportId);
    if (existing !== null) return { reportId, state: existing };
    if (item.closed) return yield* closed;
    // A question already has its card, which is the one place Chief answers it.
    if (reportId.startsWith(QUESTION_PREFIX)) {
      yield* coordination.release(reportId.slice(QUESTION_PREFIX.length));
      return { reportId, state: "delivered" as const };
    }
    if (item.cancelled) {
      return yield* new SupervisorOperationError({ reason: "cancelled", state: "cancelled" });
    }
    yield* requireLive(item.report.projectId);
    yield* reports.queueForChief(fromReport(item.report, reason));
    return { reportId, state: "queued" as const };
  });

  const escalateNudge = Effect.fn("SupervisorOperations.escalateNudge")(function* (
    principal: AuthSessionId,
    reason: SupervisorEscalationReason,
    interventionId: string,
  ) {
    const key = `nudge:${interventionId}`;
    const [row] = yield* sql<{ reservation: string; state: string; principal: string | null }>`
      SELECT reservation_json AS reservation, state, supervisor_peer_session_id AS principal
      FROM chief_coordination_interventions
      WHERE environment_id = ${environmentId} AND intervention_id = ${interventionId}
    `;
    if (row === undefined) return yield* new SupervisorOperationError({ reason: "not-found" });
    if (row.principal !== principal) {
      return yield* new SupervisorOperationError({ reason: "forbidden" });
    }
    const reservation = yield* decodeReservation(row.reservation);
    const existing = yield* chiefState(key);
    yield* requireBinding(principal, reservation.projectId, existing !== null);
    if (existing !== null) return { reportId: key, state: existing };
    if (row.state === "pending") {
      return yield* new SupervisorOperationError({ reason: "nudge-pending" });
    }
    yield* requireLive(reservation.projectId);
    yield* reports.queueForChief({
      originEnvironmentId: environmentId,
      reportId: key,
      projectId: reservation.projectId,
      leadThreadId: reservation.leadThreadId,
      senderThreadId: null,
      flag: "none",
      forwardedBy: "supervisor",
      reason,
      text: "The project Lead has not responded to a Supervisor reminder.",
    });
    return { reportId: key, state: "queued" as const };
  });

  const escalate = Effect.fn("SupervisorOperations.escalate")(function* (
    principal: AuthSessionId,
    input: {
      readonly reason: SupervisorEscalationReason;
      readonly reportId?: string;
      readonly interventionId?: string;
      readonly relatedReportId?: string;
    },
  ) {
    yield* requireEnabled;
    const { reason, reportId, interventionId, relatedReportId } = input;
    const result = yield* sql.withTransaction(
      Effect.gen(function* () {
        if (reportId !== undefined && interventionId === undefined) {
          return relatedReportId === undefined || relatedReportId === reportId
            ? yield* escalateReport(principal, reason, reportId)
            : yield* escalateConflict(principal, reason, [reportId, relatedReportId]);
        }
        if (interventionId !== undefined && reportId === undefined) {
          return yield* escalateNudge(principal, reason, interventionId);
        }
        return yield* new SupervisorOperationError({ reason: "invalid-request" });
      }),
    );
    if (result.state !== "queued") return result;
    // An escalation does not wait for the next delivery tick.
    yield* reports.deliverPending();
    return { reportId: result.reportId, state: (yield* chiefState(result.reportId)) ?? "queued" };
  });

  const proposeNudge = Effect.fn("SupervisorOperations.proposeNudge")(function* (
    principal: AuthSessionId,
    projectId: ProjectId,
    reason: typeof SupervisorNudgeReason.Type,
  ) {
    yield* requireEnabled;
    yield* requireBinding(principal, projectId);
    if ((yield* routes.status(projectId)).mode !== "shadow") {
      return yield* new SupervisorOperationError({ reason: "not-shadow" });
    }
    const window = Math.floor((yield* Clock.currentTimeMillis) / PROPOSAL_WINDOW_MS);
    yield* propose(`proposal:nudge:${projectId}:${reason}:${window}`, {
      projectId,
      operation: "nudge",
      reason,
    });
    return { projectId, state: "proposed" as const };
  }, sql.withTransaction);

  /** Current thread state only: no transcripts, tool output or report text. */
  const evidence = Effect.fn("SupervisorOperations.evidence")(function* (
    principal: AuthSessionId,
    projectId: ProjectId,
  ) {
    yield* requireEnabled;
    yield* requireBinding(principal, projectId);
    const rows = yield* sql<{
      threadId: string;
      role: "lead" | "worker";
      status: string | null;
      settled: number;
      snoozedUntil: string | null;
      pendingRequest: number;
    }>`
      WITH members(thread_id, role) AS (
        SELECT lead_thread_id, 'lead' FROM project_leads
        WHERE project_id = ${projectId} AND state = 'bound'
        UNION ALL
        SELECT worker.thread_id, 'worker' FROM project_lead_workers AS worker
        JOIN project_leads AS binding ON binding.project_id = worker.project_id
          AND binding.lead_thread_id = worker.launched_by_thread_id AND binding.state = 'bound'
        WHERE worker.project_id = ${projectId}
      )
      SELECT thread.thread_id AS threadId, members.role AS role,
        (SELECT status FROM orchestration_v2_projection_runs AS run
          WHERE run.thread_id = thread.thread_id
            AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          LIMIT 1) AS status,
        COALESCE(json_extract(thread.payload_json, '$.settledOverride') = 'settled', 0) AS settled,
        json_extract(thread.payload_json, '$.snoozedUntil') AS snoozedUntil,
        EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
          WHERE request.thread_id = thread.thread_id AND request.status = 'pending') AS pendingRequest
      FROM members
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = members.thread_id
      WHERE thread.project_id = ${projectId}
        AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
      ORDER BY members.role, thread.updated_at DESC
      LIMIT ${EVIDENCE_LIMIT}
    `;
    const threads = yield* Effect.forEach(rows, (row) =>
      Effect.map(
        sql<{ url: string }>`
          SELECT json_extract(link.value, '$.url') AS url
          FROM orchestration_v2_projection_threads AS thread,
            json_each(thread.payload_json, '$.pullRequests') AS link
          WHERE thread.thread_id = ${row.threadId}
            AND json_extract(link.value, '$.source') IS NOT 'stack-dismissed'
            AND json_extract(link.value, '$.url') IS NOT NULL
        `,
        (links) => ({
          threadId: ThreadId.make(row.threadId),
          role: row.role,
          status: row.status ?? "idle",
          settled: row.settled === 1,
          snoozedUntil: row.snoozedUntil,
          pendingRequest: row.pendingRequest === 1,
          pullRequests: links.map((link) => link.url),
        }),
      ),
    );
    return {
      projectId,
      observedAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
      threads,
    };
  });

  const route = Effect.fn("SupervisorOperations.route")(function* (
    principal: AuthSessionId,
    projectId: ProjectId,
  ) {
    yield* requireEnabled;
    yield* requireBinding(principal, projectId);
    return yield* routes.status(projectId);
  });

  return { sweep, accept, close, escalate, proposeNudge, evidence, route };
});

export class SupervisorOperations extends Context.Service<
  SupervisorOperations,
  Effect.Success<ReturnType<typeof make>>
>()("t3/chiefCoordination/SupervisorOperations") {}

export const layer = (host: { readonly environmentId: EnvironmentId; readonly enabled: boolean }) =>
  Layer.effect(SupervisorOperations, make(host));

export const layerHost = Layer.unwrap(
  Effect.gen(function* () {
    const { chiefCoordination } = yield* FeatureFlags.FeatureFlags;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    return layer({
      environmentId: yield* environment.getEnvironmentId,
      enabled: chiefCoordination,
    });
  }),
);

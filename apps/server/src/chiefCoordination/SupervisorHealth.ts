// Watches live routes without any help from Supervisor: it marks outages, sends flagged work to
// Chief while they last, and releases the question cards that were waiting.
import { type AuthSessionId, type EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import * as ChiefCoordination from "./ChiefCoordination.ts";
import { deliveryOfReport, SupervisorReport } from "./reportRecords.ts";
import * as SupervisorReports from "./SupervisorReports.ts";
import * as SupervisorRoute from "./SupervisorRoute.ts";

/** Two five-minute sweeps, with slack for the second to arrive. */
const SWEEP_GRACE_MS = 10.5 * 60 * 1000;
const FLAGGED_INTAKE_MS = 2 * 60 * 1000;
const ROUTINE_INTAKE_MS = SWEEP_GRACE_MS;
/** A longer pause between ticks means the host slept or restarted. */
const RESUMED_AFTER_MS = 60 * 1000;

const decodeReport = Schema.decodeUnknownEffect(Schema.fromJsonString(SupervisorReport));

const make = Effect.fn("SupervisorHealth.make")(function* (host: {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const routes = yield* SupervisorRoute.SupervisorRoute;
  const reports = yield* SupervisorReports.SupervisorReports;
  const coordination = yield* ChiefCoordination.ChiefCoordination;
  const { environmentId } = host;
  const clock = yield* Ref.make({ tickedAt: -Infinity, resumedAt: 0 });

  const liveRoutes = Effect.gen(function* () {
    const rows = yield* sql<{
      projectId: string;
      principal: string;
      changedAt: number;
      degradedSince: number | null;
    }>`
      SELECT project_id AS projectId, supervisor_peer_session_id AS principal,
        COALESCE(route_changed_at_ms, 0) AS changedAt, route_degraded_since_ms AS degradedSince
      FROM chief_coordination_enrollments WHERE route_mode = 'live'
    `;
    return yield* Effect.forEach(rows, (row) =>
      Effect.map(routes.status(ProjectId.make(row.projectId)), (status) => ({
        ...row,
        projectId: status.projectId,
        principal: row.principal as AuthSessionId,
        status,
        // What the host can see for itself, apart from whether Supervisor is keeping up.
        broken: status.reason === "supervisor-degraded" ? null : status.reason,
      })),
    );
  });
  type LiveRoute = Effect.Success<typeof liveRoutes>[number];

  const health = Effect.fnUntraced(function* (principal: AuthSessionId) {
    const [row] = yield* sql<{
      sweptAt: number | null;
      degradedSince: number | null;
      recoveredAt: number | null;
    }>`
      SELECT swept_at_ms AS sweptAt, degraded_since_ms AS degradedSince,
        recovered_at_ms AS recoveredAt
      FROM chief_coordination_supervisors WHERE session_id = ${principal}
    `;
    return row ?? { sweptAt: null, degradedSince: null, recoveredAt: null };
  });

  const waitingReports = (projectId: ProjectId) => sql<{ createdAt: number; flagged: number }>`
    SELECT created_at_ms AS createdAt,
      json_extract(payload_json, '$.flag') <> 'none' AS flagged
    FROM chief_coordination_outbox
    WHERE origin_environment_id = ${environmentId} AND kind = 'report-supervisor'
      AND delivered_at_ms IS NULL AND cancelled_at_ms IS NULL AND closed_at_ms IS NULL
      AND json_extract(payload_json, '$.projectId') = ${projectId}
  `;

  /** Marks a principal degraded, or recovered once it sweeps and takes reports in again. */
  const judge = Effect.fnUntraced(function* (
    principal: AuthSessionId,
    served: ReadonlyArray<LiveRoute>,
    now: number,
    resumedAt: number,
  ) {
    const state = yield* health(principal);
    if (state.degradedSince !== null) {
      if (state.sweptAt === null || state.sweptAt < state.degradedSince) return;
      const waiting = yield* Effect.forEach(served, (route) => waitingReports(route.projectId));
      const [accepted] = yield* sql`
        SELECT 1 FROM chief_coordination_outbox AS report
        JOIN chief_coordination_enrollments AS route
          ON route.project_id = json_extract(report.payload_json, '$.projectId')
        WHERE report.kind = 'report-supervisor' AND report.delivered_at_ms >= ${state.degradedSince}
          AND route.supervisor_peer_session_id = ${principal}
      `;
      if (accepted === undefined && waiting.some((rows) => rows.length > 0)) return;
      yield* sql`
        UPDATE chief_coordination_supervisors
        SET degraded_since_ms = NULL, recovered_at_ms = ${now} WHERE session_id = ${principal}
      `;
      return;
    }
    let missed = false;
    for (const route of served) {
      // Every clock restarts when the route changes, Supervisor recovers or the host wakes.
      const floor = Math.max(route.changedAt, state.recoveredAt ?? 0, resumedAt);
      const overdue = (since: number, limit: number) => now - Math.max(since, floor) > limit;
      missed ||=
        overdue(state.sweptAt ?? 0, SWEEP_GRACE_MS) ||
        (yield* waitingReports(route.projectId)).some((report) =>
          overdue(report.createdAt, report.flagged === 1 ? FLAGGED_INTAKE_MS : ROUTINE_INTAKE_MS),
        );
    }
    if (!missed) return;
    yield* sql`
      INSERT INTO chief_coordination_supervisors (session_id, degraded_since_ms)
      VALUES (${principal}, ${now})
      ON CONFLICT (session_id) DO UPDATE SET degraded_since_ms = excluded.degraded_since_ms
    `;
  });

  const notice = (reportId: string, projectId: ProjectId | null, route: boolean, text: string) =>
    reports.queueForChief({
      originEnvironmentId: environmentId,
      reportId,
      projectId,
      leadThreadId: null,
      senderThreadId: null,
      flag: "none",
      forwardedBy: "host",
      reason: route ? "route-degraded" : "supervisor-degraded",
      text,
    });

  /** Sends a degraded route's flagged reports to Chief and raises one notice per outage. */
  const fallBack = Effect.fnUntraced(function* (route: LiveRoute, now: number) {
    const outage = (yield* health(route.principal)).degradedSince;
    if (route.broken === null) {
      yield* sql`
        UPDATE chief_coordination_enrollments SET route_degraded_since_ms = NULL
        WHERE project_id = ${route.projectId} AND route_degraded_since_ms IS NOT NULL
      `;
      if (outage === null) return;
      yield* notice(
        `outage-principal:${route.principal}:${outage}`,
        null,
        false,
        "Supervisor stopped taking project reports. Flagged reports come to Chief until it recovers, and routine ones wait.",
      );
    } else {
      const since = route.degradedSince ?? now;
      yield* sql`
        UPDATE chief_coordination_enrollments SET route_degraded_since_ms = ${since}
        WHERE project_id = ${route.projectId} AND route_degraded_since_ms IS NULL
      `;
      yield* notice(
        `outage-route:${route.projectId}:${route.broken}:${since}`,
        route.projectId,
        true,
        `The live route for project ${route.projectId} is degraded (${route.broken}). Flagged reports come to Chief, and routine ones wait.`,
      );
    }
    const flagged = yield* sql<{ reportId: string; payload: string }>`
      SELECT request_id AS reportId, payload_json AS payload
      FROM chief_coordination_outbox AS report
      WHERE origin_environment_id = ${environmentId} AND kind = 'report-supervisor'
        AND closed_at_ms IS NULL AND cancelled_at_ms IS NULL
        AND json_extract(payload_json, '$.projectId') = ${route.projectId}
        AND json_extract(payload_json, '$.mode') = 'live'
        AND json_extract(payload_json, '$.flag') <> 'none'
        AND NOT EXISTS (
          SELECT 1 FROM chief_coordination_outbox AS chief
          WHERE chief.origin_environment_id = report.origin_environment_id
            AND chief.request_id = report.request_id AND chief.kind = 'report-chief'
        )
      ORDER BY created_at_ms, rowid
    `;
    for (const row of flagged) {
      // A question's card is released by `releaseCards` instead of becoming an inbox entry.
      if (row.reportId.startsWith("question:")) continue;
      const report = yield* decodeReport(row.payload);
      yield* reports.queueForChief(
        deliveryOfReport(
          report,
          "host",
          route.broken === null ? "supervisor-degraded" : "route-degraded",
        ),
      );
    }
  });

  const releaseCards = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const card of yield* coordination.heldCards) {
      const status = yield* routes
        .status(ProjectId.make(card.projectId))
        .pipe(Effect.catchTags({ SupervisorRouteError: () => Effect.succeed(null) }));
      if (card.heldUntilMs <= now || status?.mode !== "live" || status.health !== "healthy") {
        yield* coordination.release(card.requestId);
      }
    }
  });

  const tick = Effect.fn("SupervisorHealth.tick")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const { resumedAt } = yield* Ref.updateAndGet(clock, (previous) => ({
      tickedAt: now,
      resumedAt: now - previous.tickedAt > RESUMED_AFTER_MS ? now : previous.resumedAt,
    }));
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const watched = (yield* liveRoutes).filter((route) => route.broken === null);
        for (const [principal, served] of Map.groupBy(watched, (route) => route.principal)) {
          yield* judge(principal, served, now, resumedAt);
        }
        for (const route of yield* liveRoutes) yield* fallBack(route, now);
      }),
    );
    yield* reports.deliverPending();
    yield* releaseCards;
  });

  // With coordination off, keep going only until what was already routed has reached Chief.
  const hasWork = Effect.gen(function* () {
    if (yield* reports.hasPendingDeliveries) return true;
    if ((yield* coordination.heldCards).length > 0) return true;
    const unalerted = yield* sql`
      SELECT 1 FROM chief_coordination_outbox AS report
      JOIN chief_coordination_enrollments AS route
        ON route.project_id = json_extract(report.payload_json, '$.projectId')
      WHERE report.kind = 'report-supervisor' AND route.route_mode = 'live'
        AND report.closed_at_ms IS NULL AND report.cancelled_at_ms IS NULL
        AND json_extract(report.payload_json, '$.flag') <> 'none'
        AND report.request_id NOT LIKE 'question:%'
        AND NOT EXISTS (
          SELECT 1 FROM chief_coordination_outbox AS chief
          WHERE chief.origin_environment_id = report.origin_environment_id
            AND chief.request_id = report.request_id AND chief.kind = 'report-chief'
        )
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    return unalerted.length > 0;
  });

  const setup = Effect.gen(function* () {
    if (!host.enabled && !(yield* hasWork)) return;
    const run = tick().pipe(
      Effect.andThen(host.enabled ? Effect.succeed(true) : hasWork),
      Effect.catch((cause) =>
        Effect.logWarning("Could not check Supervisor reporting", { cause }).pipe(Effect.as(true)),
      ),
    );
    yield* forkParked(
      run.pipe(Effect.repeat({ schedule: Schedule.spaced("5 seconds"), until: (more) => !more })),
    );
  });

  return { tick, setup };
});

export class SupervisorHealth extends Context.Service<
  SupervisorHealth,
  Effect.Success<ReturnType<typeof make>>
>()("t3/chiefCoordination/SupervisorHealth") {}

export const layer = (host: { readonly environmentId: EnvironmentId; readonly enabled: boolean }) =>
  Layer.effect(SupervisorHealth, make(host));

const layerHost = Layer.unwrap(
  Effect.gen(function* () {
    const { chiefCoordination } = yield* FeatureFlags.FeatureFlags;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    return layer({
      environmentId: yield* environment.getEnvironmentId,
      enabled: chiefCoordination,
    });
  }),
);

export const layerMaintenance = Layer.effectDiscard(
  SupervisorHealth.use((health) => health.setup),
).pipe(Layer.provide(layerHost));

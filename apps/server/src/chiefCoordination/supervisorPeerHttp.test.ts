import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  SUPERVISOR_PEER_INTERVENTION_ROUTE,
  SUPERVISOR_ROUTE,
  type SupervisorPeerInterventionRequest,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { layerEnvironmentAuth } from "../peer/PeerLinks.testkit.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ChiefInbox from "../chiefInbox/ChiefInbox.ts";
import * as Coordination from "./ChiefCoordination.ts";
import * as Interventions from "./SupervisorInterventions.ts";
import * as Operations from "./SupervisorOperations.ts";
import * as Reports from "./SupervisorReports.ts";
import * as Route from "./SupervisorRoute.ts";
import * as PeerHttp from "./supervisorPeerHttp.ts";

const environmentId = EnvironmentId.make("destination");
const projectId = ProjectId.make("enrolled");
const leadThreadId = ThreadId.make("bound-lead");
const epoch = "2026-01-01T00:00:00.000Z";

it.live("authenticates and binds Supervisor decisions to one peer session", () =>
  Effect.gen(function* () {
    const authContext = yield* Layer.build(layerEnvironmentAuth("t3-supervisor-peer-auth-"));
    const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
    const caller = yield* auth.issueSupervisorSession({ label: "Board" });
    const another = yield* auth.issueSupervisorSession({ label: "Other Board" });
    const mcpClient = (peerLink: boolean) =>
      auth.issueMcpClientSession({
        label: "MCP",
        peerLink,
        access: "full-access",
        client: { deviceType: "bot" },
      });
    const link = yield* mcpClient(true);
    const ordinary = yield* mcpClient(false);
    const admission = Layer.effect(
      Interventions.SupervisorNudgeAdmission,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return Interventions.SupervisorNudgeAdmission.of({
          admit: ({ reservation, guard }) =>
            sql
              .withTransaction(
                guard.pipe(
                  Effect.andThen(
                    sql`INSERT INTO fixture_admissions (id) VALUES (${reservation.interventionId})`,
                  ),
                ),
              )
              .pipe(
                Effect.catchIf(
                  (error) => typeof error === "string",
                  () => Effect.void,
                ),
                Effect.as("done" as const),
              ),
        });
      }),
    );
    const host = { environmentId, enabled: true };
    const context = yield* Layer.build(
      Layer.merge(
        Interventions.layer(host).pipe(Layer.provide(admission)),
        Operations.layer(host),
      ).pipe(
        Layer.provideMerge(Coordination.layer({ ...host, ownerSubject: "owner" })),
        Layer.provideMerge(Reports.layer(host)),
        Layer.provideMerge(Route.layer({ ...host, liveEnabled: true })),
        Layer.provideMerge(ChiefInbox.layer),
        Layer.provideMerge(Sqlite.layerMemory),
      ),
    );
    const sql = Context.get(context, SqlClient.SqlClient);
    yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, 'Project', '/fixture', '[]', ${epoch}, ${epoch})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (${leadThreadId}, ${projectId}, 'Lead', 'codex', 'auto', 'default', ${epoch}, ${epoch}, '{}')
    `;
    yield* sql`
      INSERT INTO project_leads (project_id, lead_thread_id, state)
      VALUES (${projectId}, ${leadThreadId}, 'bound')
    `;
    // The auth fixture has its own database, so the route's principal row is mirrored here.
    for (const principal of [caller, another]) {
      yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, method, client_device_type, issued_at, expires_at)
        VALUES (${principal.sessionId}, 'supervisor-service', '[]', 'bearer-access-token', 'bot',
          ${epoch}, '2099-01-01T00:00:00.000Z')
      `;
    }
    yield* sql`
      INSERT INTO chief_coordination_enrollments (
        project_id, enabled, route_mode, route_environment_id, route_lead_thread_id,
        supervisor_peer_session_id
      ) VALUES (${projectId}, 0, 'live', ${environmentId}, ${leadThreadId}, ${caller.sessionId})
    `;
    yield* sql`CREATE TABLE fixture_admissions (id TEXT PRIMARY KEY NOT NULL)`;
    const web = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          PeerHttp.layer.pipe(
            Layer.provide(Layer.succeedContext(authContext)),
            Layer.provide(Layer.succeedContext(context)),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );

    const reservation = {
      interventionId: "before-intent",
      environmentId,
      projectId,
      leadThreadId,
      expiresAtMs: 1,
    };
    const call = (
      operation: SupervisorPeerInterventionRequest["operation"],
      token?: string,
      input = reservation,
      origin?: string,
    ) =>
      Effect.promise(() =>
        web.handler(
          new Request(`http://localhost${SUPERVISOR_PEER_INTERVENTION_ROUTE}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
              ...(origin === undefined ? {} : { origin }),
            },
            body: JSON.stringify({ operation, reservation: input }),
          }),
        ),
      );

    expect((yield* call("cancel-expired")).status).toBe(401);
    for (const token of [link.token, ordinary.token]) {
      expect((yield* call("cancel-expired", token)).status).toBe(401);
    }
    expect((yield* call("cancel-expired", another.token)).status).toBe(403);
    expect(
      (yield* call("cancel-expired", caller.token, reservation, "https://example.test")).status,
    ).toBe(403);
    expect(
      (yield* call("cancel-expired", caller.token, {
        ...reservation,
        environmentId: EnvironmentId.make("wrong-host"),
      })).status,
    ).toBe(403);
    expect(yield* sql`SELECT 1 FROM chief_coordination_interventions`).toEqual([]);
    for (const operation of ["cancel-expired", "stage", "accept"] as const) {
      const response = yield* call(operation, caller.token);
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.json())).toEqual({ state: "cancelled" });
    }
    expect(yield* sql`SELECT id FROM fixture_admissions`).toEqual([]);

    const liveReservation = {
      ...reservation,
      interventionId: "accepted",
      expiresAtMs: (yield* Clock.currentTimeMillis) + 60_000,
    };
    expect((yield* call("stage", caller.token, liveReservation)).status).toBe(200);
    const accepted = yield* call("accept", caller.token, liveReservation);
    expect(accepted.status).toBe(200);
    const receipt: unknown = yield* Effect.promise(() => accepted.json());
    expect(receipt).toMatchObject({ state: "accepted", acceptedAtMs: expect.any(Number) });
    const replay = yield* call("accept", caller.token, liveReservation);
    expect(yield* Effect.promise(() => replay.json())).toEqual(receipt);

    yield* sql`
      UPDATE chief_coordination_enrollments
      SET supervisor_peer_session_id = ${another.sessionId}
      WHERE project_id = ${projectId}
    `;
    expect((yield* call("accept", caller.token, liveReservation)).status).toBe(403);
    expect((yield* call("accept", another.token, liveReservation)).status).toBe(403);
    const supervise = (body: unknown, token: string) =>
      Effect.promise(async () => {
        const response = await web.handler(
          new Request(`http://localhost${SUPERVISOR_ROUTE}`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
          }),
        );
        return { status: response.status, body: (await response.json()) as unknown };
      });
    const reports = Context.get(context, Reports.SupervisorReports);
    yield* reports.submit(leadThreadId, {
      clientRequestId: "one",
      kind: "progress",
      flag: "none",
      text: "On track.",
    });
    const reportId = `report:${projectId}:one`;
    yield* sql`
      UPDATE chief_coordination_enrollments SET supervisor_peer_session_id = ${caller.sessionId}
    `;
    expect(
      (yield* supervise({ operation: "sweep", waitSeconds: 0 }, caller.token)).body,
    ).toMatchObject({ reports: [{ reportId, mode: "live", chiefAlerted: false }] });
    expect((yield* supervise({ operation: "close", reportId }, caller.token)).body).toEqual({
      reason: "not-accepted",
      state: "queued",
    });
    // Another principal sees nothing of this project, through any operation.
    expect((yield* supervise({ operation: "sweep", waitSeconds: 0 }, another.token)).body).toEqual({
      reports: [],
    });
    for (const request of [
      { operation: "accept", reportId },
      { operation: "close", reportId },
      { operation: "escalate", reportId, reason: "urgent-blocker" },
      { operation: "evidence", projectId },
      { operation: "route", projectId },
      { operation: "propose-nudge", projectId, reason: "status" },
    ]) {
      expect((yield* supervise(request, another.token)).status).toBe(403);
    }
    expect((yield* supervise({ operation: "read-thread", projectId }, caller.token)).status).toBe(
      400,
    );
    expect((yield* supervise({ operation: "route", projectId }, ordinary.token)).status).toBe(401);
    // A route refusal is the client's answer, not an outage to retry.
    for (const [reason, status] of [
      ["forbidden", 403],
      ["project-unavailable", 404],
      ["lead-unavailable", 409],
    ] as const) {
      const failing = HttpRouter.toWebHandler(
        PeerHttp.layer.pipe(
          Layer.provide(
            Layer.mock(Operations.SupervisorOperations)({
              route: () => Effect.fail(new Route.SupervisorRouteError({ reason })),
            }),
          ),
          Layer.provide(Layer.succeedContext(authContext)),
          Layer.provide(
            Layer.succeedContext(Context.omit(Operations.SupervisorOperations)(context)),
          ),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(failing.dispose));
      const response = yield* Effect.promise(() =>
        failing.handler(
          new Request(`http://localhost${SUPERVISOR_ROUTE}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${caller.token}`,
            },
            body: JSON.stringify({ operation: "route", projectId }),
          }),
        ),
      );
      expect(response.status).toBe(status);
      expect(yield* Effect.promise(() => response.json())).toEqual({ reason });
    }
    yield* auth.revokeSession(another.sessionId);
    expect((yield* call("cancel-expired", another.token)).status).toBe(401);
    expect(yield* sql`SELECT id FROM fixture_admissions`).toEqual([{ id: "accepted" }]);
  }),
);

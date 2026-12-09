import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  SUPERVISOR_PEER_INTERVENTION_ROUTE,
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
import * as Interventions from "./SupervisorInterventions.ts";
import * as PeerHttp from "./supervisorPeerHttp.ts";

const environmentId = EnvironmentId.make("destination");
const projectId = ProjectId.make("enrolled");
const leadThreadId = ThreadId.make("bound-lead");
const epoch = "2026-01-01T00:00:00.000Z";

it.live("authenticates and binds Supervisor decisions to one peer session", () =>
  Effect.gen(function* () {
    const authContext = yield* Layer.build(layerEnvironmentAuth("t3-supervisor-peer-auth-"));
    const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
    const caller = yield* auth.issueMcpClientSession({
      label: "Board peer",
      peerLink: true,
      access: "auto",
      client: { deviceType: "bot" },
    });
    const another = yield* auth.issueMcpClientSession({
      label: "Other peer",
      peerLink: true,
      access: "auto",
      client: { deviceType: "bot" },
    });
    const readonly = yield* auth.issueMcpClientSession({
      label: "Read-only peer",
      peerLink: true,
      access: "read-only",
      client: { deviceType: "bot" },
    });
    const ordinary = yield* auth.issueMcpClientSession({
      label: "Ordinary client",
      peerLink: false,
      access: "auto",
      client: { deviceType: "bot" },
    });
    const admission = Layer.effect(
      Interventions.SupervisorNudgeAdmission,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return Interventions.SupervisorNudgeAdmission.of({
          admit: ({ interventionId }) =>
            sql`INSERT INTO fixture_admissions (id) VALUES (${interventionId})`.pipe(Effect.asVoid),
        });
      }),
    );
    const context = yield* Layer.build(
      Interventions.layer({ environmentId, enabled: true }).pipe(
        Layer.provide(admission),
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
    yield* sql`
      INSERT INTO chief_coordination_enrollments (project_id, enabled, supervisor_peer_session_id)
      VALUES (${projectId}, 1, ${caller.sessionId})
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
    for (const token of [another.token, readonly.token, ordinary.token]) {
      expect((yield* call("cancel-expired", token)).status).toBe(403);
    }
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
    yield* auth.revokeMcpClientToken(another.token);
    expect((yield* call("cancel-expired", another.token)).status).toBe(401);
    expect(yield* sql`SELECT id FROM fixture_admissions`).toEqual([{ id: "accepted" }]);
  }),
);

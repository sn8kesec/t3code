import { expect, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as Route from "./SupervisorRoute.ts";

const environmentId = EnvironmentId.make("host");
const projectId = ProjectId.make("project");
const otherProjectId = ProjectId.make("other-project");
const leadThreadId = ThreadId.make("lead");
const otherLeadId = ThreadId.make("other-lead");
const chiefId = ThreadId.make("chief");
const principalSessionId = AuthSessionId.make("supervisor");
const epoch = "2026-01-01T00:00:00.000Z";
const input = { projectId, mode: "shadow", leadThreadId, principalSessionId } as const;

const layerFor = (host?: { readonly environmentId?: EnvironmentId; readonly live?: boolean }) =>
  Route.layer({
    environmentId: host?.environmentId ?? environmentId,
    enabled: true,
    liveEnabled: host?.live ?? false,
  });

const layerDatabase = layerFor().pipe(Layer.provideMerge(Sqlite.layerMemory));

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const [project, lead] of [
    [projectId, leadThreadId],
    [otherProjectId, otherLeadId],
  ] as const) {
    yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${project}, 'Project', ${`/fixture/${project}`}, '[]', ${epoch}, ${epoch})
    `;
    yield* sql`
      INSERT INTO project_leads (project_id, lead_thread_id, state)
      VALUES (${project}, ${lead}, 'bound')
    `;
  }
  for (const [thread, project] of [
    [leadThreadId, projectId],
    [otherLeadId, otherProjectId],
    [chiefId, otherProjectId],
  ] as const) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (${thread}, ${project}, 'Lead', 'codex', 'auto', 'default', ${epoch}, ${epoch}, '{}')
    `;
  }
  yield* sql`INSERT INTO chief_inbox_designation (singleton, thread_id) VALUES (1, ${chiefId})`;
  yield* sql`
    INSERT INTO auth_sessions (session_id, subject, scopes, method, client_device_type, issued_at, expires_at)
    VALUES (${principalSessionId}, 'supervisor-service', '[]', 'bearer-access-token', 'bot',
      ${epoch}, '2099-01-01T00:00:00.000Z')
  `;
  return sql;
});

const goLive = (sql: SqlClient.SqlClient) =>
  sql`UPDATE chief_coordination_enrollments SET route_mode = 'live' WHERE project_id = ${projectId}`;

it.effect("sets and clears a route without touching question enrollment", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const route = yield* Route.SupervisorRoute;
    yield* sql`
      INSERT INTO chief_coordination_enrollments (project_id, enabled, questions_enabled)
      VALUES (${projectId}, 0, 1)
    `;
    expect(yield* route.status(projectId)).toMatchObject({
      mode: "absent",
      leadThreadId,
      chaseOwner: "chief",
    });
    expect(yield* route.set(input)).toMatchObject({
      mode: "shadow",
      health: "healthy",
      chaseOwner: "chief",
    });
    expect(yield* route.clear(projectId)).toMatchObject({ mode: "absent" });
    // The principal stays bound so it can still read how its reservations ended.
    expect(
      yield* sql`
        SELECT enabled, questions_enabled AS questions, supervisor_peer_session_id AS principal
        FROM chief_coordination_enrollments
      `,
    ).toEqual([{ enabled: 0, questions: 1, principal: principalSessionId }]);
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect("binds only the bound local lead and an active principal", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const route = yield* Route.SupervisorRoute;
    const reason = (attempt: Parameters<typeof route.set>[0]) =>
      route.set(attempt).pipe(
        Effect.flip,
        Effect.map((error) => (error._tag === "SupervisorRouteError" ? error.reason : error._tag)),
      );

    expect(yield* reason({ ...input, leadThreadId: otherLeadId })).toBe("lead-unavailable");
    expect(yield* reason({ ...input, projectId: ProjectId.make("missing") })).toBe(
      "project-unavailable",
    );
    expect(yield* reason({ ...input, principalSessionId: AuthSessionId.make("nobody") })).toBe(
      "principal-unavailable",
    );
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = '{"linkOrigin":{"sessionId":"peer"}}' WHERE thread_id = ${leadThreadId}
    `;
    expect(yield* reason(input)).toBe("lead-unavailable");
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = '{}'
      WHERE thread_id = ${leadThreadId}
    `;
    yield* sql`UPDATE chief_inbox_designation SET thread_id = ${leadThreadId}`;
    expect(yield* reason(input)).toBe("lead-unavailable");
    expect(yield* sql`SELECT 1 FROM chief_coordination_enrollments`).toEqual([]);
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect("keeps supervisor chase ownership when a live route cannot be honoured", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const route = yield* Route.SupervisorRoute;
    yield* route.set(input);
    yield* goLive(sql);

    const read = (host?: Parameters<typeof layerFor>[0]) =>
      Route.SupervisorRoute.use((service) => service.status(projectId)).pipe(
        Effect.provide(layerFor(host), { local: true }),
      );
    const degraded = (reason: string) => ({
      mode: "live",
      health: "degraded",
      reason,
      chaseOwner: "supervisor",
    });

    expect(yield* read({ live: true })).toMatchObject({ mode: "live", health: "healthy" });
    expect(yield* read()).toMatchObject(degraded("disabled"));
    expect(
      yield* read({ live: true, environmentId: EnvironmentId.make("copied-host") }),
    ).toMatchObject(degraded("environment-changed"));

    yield* sql`UPDATE chief_coordination_supervisors SET degraded_since_ms = 1`;
    expect(yield* read({ live: true })).toMatchObject(degraded("supervisor-degraded"));
    yield* sql`UPDATE auth_sessions SET revoked_at = ${epoch}`;
    expect(yield* read({ live: true })).toMatchObject(degraded("principal-unavailable"));
    yield* sql`UPDATE project_leads SET lead_thread_id = 'replacement' WHERE project_id = ${projectId}`;
    expect(yield* read({ live: true })).toMatchObject(degraded("lead-changed"));
    yield* sql`DELETE FROM project_leads WHERE project_id = ${projectId}`;
    expect(yield* read({ live: true })).toMatchObject(degraded("lead-unavailable"));
    yield* sql`UPDATE projection_projects SET deleted_at = ${epoch}`;
    expect(yield* read({ live: true })).toMatchObject(degraded("lead-unavailable"));

    // A storage failure is an error, never an absent route.
    yield* sql`DROP TABLE chief_coordination_enrollments`;
    expect((yield* Effect.flip(route.status(projectId)))._tag).toBe("SqlError");
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect("shows a lead its own route and Chief every route", () =>
  Effect.gen(function* () {
    yield* seed;
    const route = yield* Route.SupervisorRoute;
    yield* route.set(input);

    expect(yield* route.viewFor(leadThreadId)).toMatchObject([{ projectId, mode: "shadow" }]);
    expect(yield* route.viewFor(otherLeadId)).toMatchObject([
      { projectId: otherProjectId, mode: "absent" },
    ]);
    expect(yield* route.viewFor(chiefId)).toMatchObject([{ projectId }]);
    expect(yield* Effect.flip(route.viewFor(ThreadId.make("worker")))).toMatchObject({
      reason: "forbidden",
    });
  }).pipe(Effect.provide(layerDatabase)),
);

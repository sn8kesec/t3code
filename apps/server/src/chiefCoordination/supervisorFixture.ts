import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const environmentId = EnvironmentId.make("host");
export const projectId = ProjectId.make("project");
export const otherProjectId = ProjectId.make("other-project");
export const leadThreadId = ThreadId.make("lead");
export const otherLeadId = ThreadId.make("other-lead");
export const chiefId = ThreadId.make("chief");
export const principalSessionId = AuthSessionId.make("supervisor");
export const epoch = "2026-01-01T00:00:00.000Z";

/** Two projects with bound Leads, a Chief and one Supervisor principal, in a disposable database. */
export const seed = Effect.gen(function* () {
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

export const goLive = (sql: SqlClient.SqlClient) =>
  sql`UPDATE chief_coordination_enrollments SET route_mode = 'live' WHERE project_id = ${projectId}`;

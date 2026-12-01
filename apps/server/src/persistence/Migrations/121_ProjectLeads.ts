import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE project_leads (
      project_id TEXT NOT NULL PRIMARY KEY,
      lead_thread_id TEXT UNIQUE,
      state TEXT NOT NULL CHECK (state IN (
        'needs_adoption', 'conflict', 'eligible', 'bound', 'replacement_pending', 'suppressed'
      )),
      revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
      CHECK ((state = 'bound') = (lead_thread_id IS NOT NULL))
    )
  `;

  yield* sql`
    INSERT INTO project_leads (project_id, state)
    SELECT project.project_id, CASE WHEN (
      SELECT COUNT(*) FROM orchestration_v2_projection_threads thread
      WHERE thread.project_id = project.project_id AND thread.deleted_at IS NULL
        AND lower(trim(thread.title)) = 'lead'
        AND json_extract(thread.payload_json, '$.lineage.parentThreadId') IS NULL
        AND json_extract(thread.payload_json, '$.linkOrigin') IS NULL
        AND coalesce(json_extract(thread.payload_json, '$.lineage.workflowStep'), 0) = 0
    ) > 1 THEN 'conflict' ELSE 'needs_adoption' END
    FROM projection_projects project WHERE project.deleted_at IS NULL
  `;

  yield* sql`
    CREATE TABLE project_lead_adoption_backups (
      project_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      previous_state TEXT NOT NULL,
      previous_thread_id TEXT,
      candidate_thread_id TEXT,
      candidate_title TEXT,
      PRIMARY KEY (project_id, revision)
    )
  `;

  yield* sql`
    CREATE TABLE project_lead_workers (
      position INTEGER PRIMARY KEY,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL UNIQUE,
      launched_by_thread_id TEXT NOT NULL,
      inherited_branch TEXT
    )
  `;
  yield* sql`
    CREATE INDEX project_lead_workers_project_position ON project_lead_workers (project_id, position)
  `;
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE chief_coordination_enrollments ADD COLUMN route_mode TEXT
    CHECK (route_mode IN ('shadow', 'live'))`;
  yield* sql`ALTER TABLE chief_coordination_enrollments ADD COLUMN route_environment_id TEXT`;
  yield* sql`ALTER TABLE chief_coordination_enrollments ADD COLUMN route_lead_thread_id TEXT`;
  yield* sql`ALTER TABLE chief_coordination_enrollments ADD COLUMN route_changed_at_ms INTEGER`;
  yield* sql`ALTER TABLE chief_coordination_enrollments ADD COLUMN route_degraded_since_ms INTEGER`;
  // One row per Supervisor session, so an outage has one start however many projects it serves.
  yield* sql`
    CREATE TABLE chief_coordination_supervisors (
      session_id TEXT PRIMARY KEY NOT NULL,
      swept_at_ms INTEGER,
      degraded_since_ms INTEGER,
      recovered_at_ms INTEGER
    )
  `;
  yield* sql`ALTER TABLE chief_coordination_outbox ADD COLUMN closed_at_ms INTEGER`;
  yield* sql`ALTER TABLE chief_coordination_questions ADD COLUMN held_until_ms INTEGER`;
  yield* sql`ALTER TABLE chief_inbox_entries ADD COLUMN origin_environment_id TEXT`;
  yield* sql`ALTER TABLE chief_inbox_entries ADD COLUMN report_id TEXT`;
  yield* sql`ALTER TABLE chief_inbox_entries ADD COLUMN report_json TEXT
    CHECK (report_json IS NULL OR json_valid(report_json))`;
  yield* sql`
    CREATE UNIQUE INDEX chief_inbox_entries_by_report
    ON chief_inbox_entries (origin_environment_id, report_id) WHERE report_id IS NOT NULL
  `;
});

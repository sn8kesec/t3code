import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE project_association_requests (
      request_id TEXT PRIMARY KEY NOT NULL,
      home_environment_id TEXT NOT NULL,
      home_project_id TEXT NOT NULL,
      member_environment_id TEXT NOT NULL,
      member_project_id TEXT NOT NULL,
      side TEXT NOT NULL CHECK (side IN ('home', 'member')),
      state TEXT NOT NULL,
      local_project_id TEXT GENERATED ALWAYS AS (
        CASE side WHEN 'home' THEN home_project_id ELSE member_project_id END
      ) STORED,
      former_lead_thread_id TEXT,
      CHECK (home_environment_id <> member_environment_id),
      CHECK (
        (side = 'home' AND state IN ('reserved', 'confirmed', 'cancelled')) OR
        (side = 'member' AND state IN ('attached', 'detached', 'cancelled'))
      )
    )
  `;

  yield* sql`
    CREATE INDEX project_association_requests_by_project
      ON project_association_requests (local_project_id, side, state)
  `;

  yield* sql`
    CREATE UNIQUE INDEX project_association_requests_active_member
      ON project_association_requests (member_project_id)
      WHERE side = 'member' AND state = 'attached'
  `;

  yield* sql`
    CREATE UNIQUE INDEX project_association_requests_active_pair
      ON project_association_requests (home_project_id, member_environment_id, member_project_id)
      WHERE side = 'home' AND state IN ('reserved', 'confirmed')
  `;

  // Keep the fence even when a previous server version opens this database.
  yield* sql`
    CREATE TRIGGER project_association_member_lead_insert
    BEFORE INSERT ON project_leads
    WHEN NEW.state <> 'suppressed' AND EXISTS (
      SELECT 1 FROM project_association_requests
      WHERE local_project_id = NEW.project_id AND side = 'member' AND state = 'attached'
    )
    BEGIN
      SELECT RAISE(ABORT, 'The project Lead is managed by its home environment.');
    END
  `;

  yield* sql`
    CREATE TRIGGER project_association_member_lead_update
    BEFORE UPDATE ON project_leads
    WHEN NEW.state <> 'suppressed' AND EXISTS (
      SELECT 1 FROM project_association_requests
      WHERE local_project_id = NEW.project_id AND side = 'member' AND state = 'attached'
    )
    BEGIN
      SELECT RAISE(ABORT, 'The project Lead is managed by its home environment.');
    END
  `;
});

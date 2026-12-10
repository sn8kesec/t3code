import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE chief_coordination_questions ADD COLUMN dismissed_at_ms INTEGER`;
  yield* sql`DROP INDEX chief_coordination_outbox_pending`;
  yield* sql`
    CREATE INDEX chief_coordination_outbox_pending
    ON chief_coordination_outbox (kind, available_at_ms)
    WHERE delivered_at_ms IS NULL AND cancelled_at_ms IS NULL
  `;
  yield* sql`
    CREATE TABLE chief_coordination_unrouted_requests (
      request_id TEXT PRIMARY KEY NOT NULL
        REFERENCES orchestration_v2_projection_runtime_requests(runtime_request_id) ON DELETE CASCADE
    )
  `;
});

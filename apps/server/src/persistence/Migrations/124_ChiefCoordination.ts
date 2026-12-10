import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE chief_coordination_enrollments (
      project_id TEXT PRIMARY KEY NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
    )
  `;
  yield* sql`
    CREATE TABLE chief_coordination_questions (
      origin_environment_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      origin_thread_id TEXT NOT NULL,
      lead_thread_id TEXT NOT NULL,
      chief_thread_id TEXT NOT NULL,
      question_json TEXT NOT NULL CHECK (json_valid(question_json)),
      created_at_ms INTEGER NOT NULL,
      decision_json TEXT CHECK (decision_json IS NULL OR json_valid(decision_json)),
      acknowledged_at_ms INTEGER CHECK (acknowledged_at_ms IS NULL OR decision_json IS NOT NULL),
      PRIMARY KEY (origin_environment_id, request_id)
    )
  `;
  yield* sql`
    CREATE INDEX chief_coordination_questions_by_chief
    ON chief_coordination_questions (chief_thread_id, created_at_ms)
    WHERE acknowledged_at_ms IS NULL
  `;
  yield* sql`
    CREATE TABLE chief_coordination_outbox (
      origin_environment_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      destination_environment_id TEXT NOT NULL,
      destination_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      created_at_ms INTEGER NOT NULL,
      available_at_ms INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      delivered_at_ms INTEGER,
      PRIMARY KEY (origin_environment_id, request_id, destination_environment_id, destination_key, kind)
    )
  `;
  yield* sql`
    CREATE INDEX chief_coordination_outbox_pending
    ON chief_coordination_outbox (available_at_ms)
    WHERE delivered_at_ms IS NULL
  `;
});

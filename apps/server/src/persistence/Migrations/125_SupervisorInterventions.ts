import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE chief_coordination_interventions (
      environment_id TEXT NOT NULL,
      intervention_id TEXT NOT NULL,
      reservation_json TEXT NOT NULL CHECK (json_valid(reservation_json)),
      expires_at_ms INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'cancelled')),
      accepted_at_ms INTEGER,
      CHECK ((state = 'accepted') = (accepted_at_ms IS NOT NULL)),
      PRIMARY KEY (environment_id, intervention_id)
    )
  `;
  yield* sql`
    ALTER TABLE chief_coordination_outbox ADD COLUMN cancelled_at_ms INTEGER
  `;
  yield* sql`DROP INDEX chief_coordination_outbox_pending`;
  yield* sql`
    CREATE INDEX chief_coordination_outbox_pending
    ON chief_coordination_outbox (available_at_ms)
    WHERE delivered_at_ms IS NULL AND cancelled_at_ms IS NULL
  `;
});

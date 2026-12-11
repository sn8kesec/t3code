import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE chief_coordination_enrollments ADD COLUMN supervisor_peer_session_id TEXT`;
  yield* sql`ALTER TABLE chief_coordination_interventions ADD COLUMN supervisor_peer_session_id TEXT`;
});

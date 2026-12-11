import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Existing enrollments used one flag. The owner control grants only question routing.
  yield* sql`ALTER TABLE chief_coordination_enrollments ADD COLUMN questions_enabled INTEGER
    CHECK (questions_enabled IN (0, 1))`;
});

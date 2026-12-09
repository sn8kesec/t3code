import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE chief_inbox_designation (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      thread_id TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE chief_inbox_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chief_thread_id TEXT NOT NULL,
      sender_thread_id TEXT NOT NULL,
      sender_title TEXT NOT NULL,
      posted_at TEXT NOT NULL,
      text TEXT NOT NULL CHECK (length(text) <= 8000),
      read_at_ms INTEGER
    )
  `;
  yield* sql`
    CREATE INDEX chief_inbox_entries_by_thread
    ON chief_inbox_entries (chief_thread_id, id)
  `;
  yield* sql`
    CREATE INDEX chief_inbox_unread_by_thread
    ON chief_inbox_entries (chief_thread_id) WHERE read_at_ms IS NULL
  `;
  yield* sql`
    CREATE INDEX chief_inbox_read_expiry
    ON chief_inbox_entries (read_at_ms) WHERE read_at_ms IS NOT NULL
  `;
});

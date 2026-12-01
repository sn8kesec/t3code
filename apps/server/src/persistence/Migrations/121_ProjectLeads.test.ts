import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("121_ProjectLeads", (it) => {
  it.effect("requires an explicit adoption decision for existing projects", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 120 });
      for (const [id, deletedAt] of [
        ["existing", null],
        ["ambiguous", null],
        ["deleted", "2026-10-01"],
      ] as const) {
        yield* sql`
          INSERT INTO projection_projects
            (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
          VALUES (${id}, 'repo', ${"/tmp/" + id}, '[]', '2026-10-01', '2026-10-01', ${deletedAt})
        `;
      }
      for (const id of ["first", "second"]) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode,
            interaction_mode, created_at, updated_at, payload_json
          ) VALUES (
            ${id}, 'ambiguous', 'Lead', 'codex', 'approval-required',
            'default', '2026-10-01', '2026-10-01', '{}'
          )
        `;
      }
      yield* runMigrations();
      yield* runMigrations();
      assert.deepStrictEqual(yield* sql`SELECT * FROM project_leads ORDER BY project_id`, [
        { project_id: "ambiguous", lead_thread_id: null, state: "conflict", revision: 0 },
        { project_id: "existing", lead_thread_id: null, state: "needs_adoption", revision: 0 },
      ]);
    }),
  );
});

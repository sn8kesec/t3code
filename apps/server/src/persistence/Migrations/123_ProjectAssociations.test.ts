import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "project association Lead fence",
  (it) => {
    it.effect("keeps earlier server writes from activating a member Lead", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`
        INSERT INTO project_association_requests (
          request_id, home_environment_id, home_project_id, member_environment_id,
          member_project_id, side, state
        ) VALUES ('link', 'home', 'source', 'member', 'destination', 'member', 'attached')
      `;

        const insert = yield* Effect.result(sql`
        INSERT INTO project_leads (project_id, state) VALUES ('destination', 'eligible')
      `);
        assert.strictEqual(insert._tag, "Failure");
        yield* sql`
        INSERT INTO project_leads (project_id, state) VALUES
          ('destination', 'suppressed'), ('unrelated', 'eligible')
      `;
        for (const state of ["eligible", "replacement_pending", "conflict", "needs_adoption"]) {
          const update = yield* Effect.result(sql`
          UPDATE project_leads SET state = ${state} WHERE project_id = 'destination'
        `);
          assert.strictEqual(update._tag, "Failure");
        }
        const bind = yield* Effect.result(sql`
        UPDATE project_leads SET state = 'bound', lead_thread_id = 'duplicate'
        WHERE project_id = 'destination'
      `);
        assert.strictEqual(bind._tag, "Failure");

        yield* sql`UPDATE project_association_requests SET state = 'detached' WHERE request_id = 'link'`;
        yield* sql`UPDATE project_leads SET state = 'needs_adoption' WHERE project_id = 'destination'`;
        assert.deepStrictEqual(yield* sql`SELECT state FROM project_leads ORDER BY project_id`, [
          { state: "needs_adoption" },
          { state: "eligible" },
        ]);
      }),
    );
  },
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { B1_SEED, makeDisposableHome, openHome } from "./home.ts";

it.layer(NodeServices.layer)("B1 disposable homes", (it) => {
  it.effect("seeds a bound Lead, an owner and a fixed work item, then removes the home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { home, other } = yield* Effect.scoped(
        Effect.gen(function* () {
          const home = yield* makeDisposableHome("T3", "retry-before-recovery");
          const other = yield* makeDisposableHome("T3", "retry-after-delivery");
          assert.notStrictEqual(home.root, other.root);
          assert.isFalse(home.recipientsDir.startsWith(path.join(home.root, "userdata")));

          const rows = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return {
              leads: yield* sql`SELECT project_id, lead_thread_id, state FROM project_leads`,
              workers: yield* sql`
                SELECT project_id, thread_id, launched_by_thread_id FROM project_lead_workers
              `,
              threads: yield* sql`
                SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id
              `,
            };
          }).pipe(Effect.provide(openHome(home)));
          assert.deepStrictEqual(rows.leads, [
            { project_id: B1_SEED.projectId, lead_thread_id: B1_SEED.leadThreadId, state: "bound" },
          ]);
          assert.deepStrictEqual(rows.workers, [
            {
              project_id: B1_SEED.projectId,
              thread_id: B1_SEED.ownerThreadId,
              launched_by_thread_id: B1_SEED.leadThreadId,
            },
          ]);
          assert.deepStrictEqual(rows.threads, [
            { thread_id: B1_SEED.leadThreadId },
            { thread_id: B1_SEED.ownerThreadId },
          ]);

          assert.strictEqual(home.workItem.revision, 1);
          assert.strictEqual(home.workItem.generation, 1);
          assert.strictEqual(home.workItem.target, B1_SEED.leadThreadId);
          assert.strictEqual(home.workItem.ownerThreadId, B1_SEED.ownerThreadId);
          const [first, second] = home.workItem.waits;
          assert.notStrictEqual(first.waitId, second.waitId);
          assert.isTrue(yield* fs.exists(home.dbPath));
          return { home, other };
        }),
      );
      assert.isFalse(yield* fs.exists(home.root));
      assert.isFalse(yield* fs.exists(other.root));
    }),
  );
});

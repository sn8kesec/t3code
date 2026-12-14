import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import type { B1WorkItemPlaceholder } from "./placeholders.ts";

export const B1_SEED = {
  projectId: "b1-project",
  leadThreadId: "b1-lead",
  ownerThreadId: "b1-owner",
  seededAt: "2026-01-01T00:00:00.000Z",
} as const;

export interface B1Home {
  readonly root: string;
  readonly dbPath: string;
  readonly recipientsDir: string;
  readonly evidenceDir: string;
  readonly workItem: B1WorkItemPlaceholder;
}

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, leadThreadId, ownerThreadId, seededAt } = B1_SEED;
  yield* sql`
    INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'b1 fixture', '/nonexistent/b1-fixture', '[]', ${seededAt}, ${seededAt})
  `;
  for (const [threadId, title] of [
    [leadThreadId, "Lead"],
    [ownerThreadId, "Owner"],
  ] as const) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode,
        interaction_mode, created_at, updated_at, payload_json
      ) VALUES (
        ${threadId}, ${projectId}, ${title}, 'codex', 'approval-required',
        'default', ${seededAt}, ${seededAt}, '{}'
      )
    `;
  }
  yield* sql`
    INSERT INTO project_leads (project_id, lead_thread_id, state, revision)
    VALUES (${projectId}, ${leadThreadId}, 'bound', 1)
    ON CONFLICT (project_id) DO UPDATE SET
      lead_thread_id = excluded.lead_thread_id, state = 'bound', revision = 1
  `;
  yield* sql`
    INSERT INTO project_lead_workers (project_id, thread_id, launched_by_thread_id)
    VALUES (${projectId}, ${ownerThreadId}, ${leadThreadId})
  `;
}).pipe(Effect.withSpan("B1.seedHome"));

/** A fresh home for one matrix row and variant, removed when the scope closes. */
export const makeDisposableHome = Effect.fn("B1.makeDisposableHome")(function* (
  caseId: string,
  variant: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: `t3-b1-${caseId}-${variant}-` });
  const dbPath = path.join(root, "userdata", "statev2.sqlite");
  // Recipients and evidence live outside userdata so a sender crash cannot touch them.
  const recipientsDir = path.join(root, "recipients");
  const evidenceDir = path.join(root, "evidence");
  yield* fs.makeDirectory(recipientsDir, { recursive: true });
  yield* fs.makeDirectory(evidenceDir, { recursive: true });
  yield* seed.pipe(Effect.provide(SqlitePersistence.layerFromPath(dbPath)));
  const home: B1Home = {
    root,
    dbPath,
    recipientsDir,
    evidenceDir,
    workItem: {
      workItemId: "b1-work-item",
      ownerThreadId: B1_SEED.ownerThreadId,
      revision: 1,
      generation: 1,
      target: B1_SEED.leadThreadId,
      waits: [
        { waitId: "b1-wait-a", revision: 1 },
        { waitId: "b1-wait-b", revision: 1 },
      ],
    },
  };
  return home;
});

/** Reopens a home's database through the standard layer, which runs today's migrations. */
export const openHome = (home: Pick<B1Home, "dbPath">) =>
  SqlitePersistence.layerFromPath(home.dbPath);

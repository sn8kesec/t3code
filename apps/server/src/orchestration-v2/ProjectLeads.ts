import {
  type ProjectId,
  type ProjectLead,
  type ProjectLeadState,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

interface ProjectLeadRow {
  readonly state: ProjectLeadState;
  readonly threadId: ThreadId | null;
  readonly revision: number;
  readonly existingThreadId: ThreadId | null;
  readonly projectArchivedAt: string | null;
  readonly threadArchivedAt: string | null;
}

export interface ProjectLeadWorkerAuthority {
  readonly projectId: ProjectId;
  readonly leadThreadId: ThreadId;
  readonly revision: number;
  readonly providerInstanceId: ProviderInstanceId;
  readonly runId: RunId;
}

export type ProjectLeadWorkerCommand = ProjectLeadWorkerAuthority &
  (
    | { readonly type: "launch"; readonly inheritedBranch: string | null }
    | { readonly type: "complete"; readonly targetSequence: number; readonly checkedAt: number }
  );

export const CurrentLeadWorkerCommand = Context.Reference<ProjectLeadWorkerCommand | undefined>(
  "t3/orchestration-v2/ProjectLeads/CurrentLeadWorkerCommand",
  { defaultValue: () => undefined },
);

export interface ProjectLeadReplacement {
  readonly revision: number;
  readonly selection: ModelSelection;
}

export const ResolveProjectLeadReplacement = Context.Reference<
  (projectId: ProjectId, deletedThreadId: ThreadId) => Effect.Effect<ProjectLeadReplacement | null>
>("t3/orchestration-v2/ProjectLeads/ResolveReplacement", {
  defaultValue: () => () => Effect.succeed(null),
});

export function makeProjectLeadThread(
  projectId: ProjectId,
  id: ThreadId,
  modelSelection: ModelSelection,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  return {
    id,
    projectId,
    title: "Lead",
    titleRenamed: true,
    createdBy: "user",
    creationSource: "server",
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    pullRequests: [],
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

export const readProjectLead = Effect.fn("ProjectLeads.read")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  const [row] = yield* sql<ProjectLeadRow>`
    SELECT COALESCE(lead.state, 'needs_adoption') AS state,
      lead.lead_thread_id AS "threadId", COALESCE(lead.revision, 0) AS revision,
      CASE WHEN thread.title = 'Lead' THEN thread.thread_id END AS "existingThreadId",
      project.archived_at AS "projectArchivedAt",
      thread.archived_at AS "threadArchivedAt"
    FROM projection_projects project
    LEFT JOIN project_leads lead USING (project_id)
    LEFT JOIN orchestration_v2_projection_threads thread
      ON thread.thread_id = lead.lead_thread_id AND thread.project_id = project.project_id
      AND thread.deleted_at IS NULL
    WHERE project.project_id = ${projectId} AND project.deleted_at IS NULL
  `;
  if (row === undefined) return null;
  const availability =
    row.threadId !== null && row.existingThreadId === null
      ? "reconcile"
      : row.projectArchivedAt !== null || row.threadArchivedAt !== null
        ? "archived"
        : row.existingThreadId !== null
          ? "available"
          : "unavailable";
  return {
    projectId,
    state: row.state,
    threadId: row.threadId,
    revision: row.revision,
    availability,
  } satisfies ProjectLead;
});

export const transitionProjectLead = Effect.fn("ProjectLeads.transition")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly projectId: ProjectId;
    readonly expected: ProjectLead["revision"];
    readonly next:
      | { readonly state: "bound"; readonly threadId: ThreadId }
      | { readonly state: Exclude<ProjectLeadState, "bound">; readonly threadId: null };
  },
) {
  const { projectId, expected, next } = input;
  const rows = yield* sql`
    INSERT INTO project_leads (project_id, state, lead_thread_id, revision)
    SELECT ${projectId}, ${next.state}, ${next.threadId}, ${expected + 1}
    WHERE EXISTS (
      SELECT 1 FROM projection_projects WHERE project_id = ${projectId} AND deleted_at IS NULL
    ) AND (
      ${expected} = 0 OR EXISTS (SELECT 1 FROM project_leads WHERE project_id = ${projectId})
    )
    ON CONFLICT (project_id) DO UPDATE SET
      state = excluded.state, lead_thread_id = excluded.lead_thread_id, revision = excluded.revision
    WHERE project_leads.revision = ${expected}
    RETURNING revision
  `;
  return rows.length === 1;
});

export const backupProjectLeadDecision = Effect.fn("ProjectLeads.backupDecision")(function* (
  sql: SqlClient.SqlClient,
  lead: ProjectLead,
  candidate?: Pick<OrchestrationV2AppThread, "id" | "title">,
) {
  yield* sql`
    INSERT INTO project_lead_adoption_backups (
      project_id, revision, previous_state, previous_thread_id, candidate_thread_id, candidate_title
    ) VALUES (
      ${lead.projectId}, ${lead.revision}, ${lead.state}, ${lead.threadId},
      ${candidate?.id ?? null}, ${candidate?.title ?? null}
    )
  `;
});

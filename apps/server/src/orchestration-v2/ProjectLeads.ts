import {
  DEFAULT_LEAD_MODEL_PREFERENCE,
  PROVIDER_DISPLAY_NAMES,
  TurnItemId,
  isRuntimeModeAbove,
  type ProjectId,
  type ProjectLead,
  type ProjectLeadState,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ProviderInstanceId,
  type RunId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import { isLeadProviderAvailable, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { providerRuntimeMode } from "./RuntimePolicy.ts";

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
    | { readonly type: "launch" }
    | { readonly type: "complete"; readonly targetSequence: number; readonly checkedAt: number }
  );

export const CurrentLeadWorkerCommand = Context.Reference<ProjectLeadWorkerCommand | undefined>(
  "t3/orchestration-v2/ProjectLeads/CurrentLeadWorkerCommand",
  { defaultValue: () => undefined },
);

export interface ProjectLeadModel {
  readonly selection: ModelSelection;
  readonly runtimeMode: "approval-required" | "auto";
  readonly fallbackReason?: string;
}

export interface ProjectLeadReplacement extends ProjectLeadModel {
  readonly revision: number;
}

export const ResolveProjectLeadReplacement = Context.Reference<
  (projectId: ProjectId, deletedThreadId: ThreadId) => Effect.Effect<ProjectLeadReplacement | null>
>("t3/orchestration-v2/ProjectLeads/ResolveReplacement", {
  defaultValue: () => () => Effect.succeed(null),
});

export const resolveProjectLeadModel = Effect.fn("ProjectLeads.resolveModel")(function* (
  settings: ServerSettings,
  project: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly defaultModelSelection: ModelSelection | null;
  },
  providers: ReadonlyArray<ServerProvider>,
  runtimeModeLimits: ProviderRegistry["Service"]["runtimeModeLimits"],
  maxRuntimeMode?: RuntimeMode,
) {
  if (isRuntimeModeAbove("approval-required", maxRuntimeMode)) return null;
  const { projectId, workspaceRoot } = project;
  const { leadModelSelection, defaultModelSelection } = resolveProjectSettings(
    settings,
    projectId,
    project,
  ).settings;
  const preference = DEFAULT_LEAD_MODEL_PREFERENCE;
  const preferred = providers.filter((provider) =>
    leadModelSelection === null
      ? provider.driver === preference.driver
      : provider.instanceId === leadModelSelection.instanceId,
  );
  const available = providers.filter((provider) =>
    isLeadProviderAvailable(settings, projectId, provider),
  );
  const resolveRuntimeMode = Effect.fnUntraced(function* (provider: ServerProvider) {
    const limits = yield* runtimeModeLimits({
      instanceId: provider.instanceId,
      scanCwd: workspaceRoot,
    });
    if (limits.some(({ mode }) => mode === "approval-required")) return null;
    return !isRuntimeModeAbove("auto", maxRuntimeMode) &&
      providerRuntimeMode("auto", provider.supportedRuntimeModes) === "auto" &&
      !limits.some(({ mode }) => mode === "auto")
      ? "auto"
      : "approval-required";
  });

  for (const provider of preferred) {
    if (!available.includes(provider)) continue;
    const runtimeMode = yield* resolveRuntimeMode(provider);
    if (runtimeMode === null) continue;
    return {
      runtimeMode,
      selection: leadModelSelection ?? {
        instanceId: provider.instanceId,
        model: preference.model,
        options: preference.options,
      },
    } satisfies ProjectLeadModel;
  }

  for (const provider of available) {
    if (defaultModelSelection && defaultModelSelection.instanceId !== provider.instanceId) continue;
    const model =
      defaultModelSelection?.model ??
      provider.models.find((candidate) => candidate.isDefault && !candidate.isCustom)?.slug ??
      provider.models.find((candidate) => !candidate.isCustom)?.slug ??
      provider.models[0]?.slug;
    if (model === undefined) continue;
    const runtimeMode = yield* resolveRuntimeMode(provider);
    if (runtimeMode === null) continue;
    const preferredProvider =
      leadModelSelection === null
        ? (PROVIDER_DISPLAY_NAMES[preference.driver] ?? preference.driver)
        : (preferred[0]?.displayName ?? leadModelSelection.instanceId);
    const disabledForProject =
      preferred.length > 0 &&
      preferred.every(
        ({ instanceId }) => !resolveProjectProviderInstanceEnabled(settings, projectId, instanceId),
      );
    const reason = disabledForProject
      ? "turned off for this project"
      : "unavailable for this project";
    return {
      selection: defaultModelSelection ?? { instanceId: provider.instanceId, model },
      runtimeMode,
      fallbackReason: `${preferredProvider} (${leadModelSelection?.model ?? preference.model}) is ${reason}. This Lead started with ${model}.`,
    } satisfies ProjectLeadModel;
  }
  return null;
});

export function makeProjectLeadFallbackEvent(
  thread: OrchestrationV2AppThread,
  message: string,
): Omit<Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }>, "id"> {
  return {
    type: "turn-item.updated",
    threadId: thread.id,
    providerInstanceId: thread.providerInstanceId,
    occurredAt: thread.createdAt,
    payload: {
      id: TurnItemId.make(`turn-item:lead-model:${thread.id}`),
      threadId: thread.id,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      type: "system_notice",
      status: "completed",
      title: "Lead model fallback",
      message,
      level: "warning",
      startedAt: null,
      completedAt: thread.createdAt,
      updatedAt: thread.createdAt,
    },
  };
}

export function makeProjectLeadThread(
  projectId: ProjectId,
  id: ThreadId,
  modelSelection: ModelSelection,
  now: DateTime.Utc,
  runtimeMode: ProjectLeadModel["runtimeMode"],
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
    runtimeMode,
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

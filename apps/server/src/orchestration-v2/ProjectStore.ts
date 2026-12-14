import {
  type ApplicationProjectEvent,
  IsoDateTime,
  ModelSelection,
  type OrchestrationProjectShell,
  type ProjectAssociationStatus,
  StoredProjectIcon,
  ProjectId,
  ProjectScript,
  ProjectTrackedFolders,
  ThreadEnvMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import {
  projectAssociationFields,
  readProjectAssociationsForShells,
} from "./ProjectAssociations.ts";

export class ProjectStoreV2Error extends Schema.TaggedError<ProjectStoreV2Error>()(
  "ProjectStoreV2Error",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project store operation '${this.operation}' failed.`;
  }
}

export const ProjectRow = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  hasCustomTitle: Schema.Boolean,
  workspaceRoot: Schema.String,
  defaultModelSelection: Schema.NullOr(ModelSelection),
  defaultThreadEnvMode: Schema.NullOr(ThreadEnvMode),
  autoPull: Schema.Boolean,
  faviconPath: Schema.NullOr(Schema.String),
  projectIcon: Schema.NullOr(StoredProjectIcon),
  scripts: Schema.Array(ProjectScript),
  trackedFolders: ProjectTrackedFolders,
  pinnedAt: Schema.NullOr(IsoDateTime),
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectRow = typeof ProjectRow.Type;

const ProjectDbRow = Schema.Struct({
  ...ProjectRow.fields,
  defaultModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  hasCustomTitle: Schema.BooleanFromBit,
  autoPull: Schema.BooleanFromBit,
  projectIcon: Schema.NullOr(Schema.fromJsonString(StoredProjectIcon)),
  scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
  trackedFolders: Schema.fromJsonString(ProjectTrackedFolders),
});

const ProjectShellDbRow = Schema.Struct({
  ...ProjectDbRow.fields,
  leadThreadId: Schema.NullOr(ThreadId),
  leadRevision: Schema.NullOr(Schema.Number),
});
type ProjectShellRow = ProjectRow & {
  readonly leadThreadId: ThreadId | null;
  readonly leadRevision: number | null;
};

function toShell(
  row: ProjectShellRow,
  associations?: ReadonlyArray<ProjectAssociationStatus>,
): OrchestrationProjectShell {
  return {
    id: row.projectId,
    title: row.title,
    hasCustomTitle: row.hasCustomTitle,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity: null,
    ...projectAssociationFields(associations),
    defaultModelSelection: row.defaultModelSelection,
    defaultThreadEnvMode: row.defaultThreadEnvMode,
    autoPull: row.autoPull,
    faviconPath: row.faviconPath,
    projectIcon: row.projectIcon,
    scripts: row.scripts,
    trackedFolders: row.trackedFolders,
    pinnedAt: row.pinnedAt,
    archivedAt: row.archivedAt,
    lead:
      row.leadThreadId === null
        ? null
        : { threadId: row.leadThreadId, revision: row.leadRevision ?? 0 },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class ProjectStoreV2 extends Context.Service<
  ProjectStoreV2,
  {
    /** Call inside the commit transaction. */
    readonly apply: (event: ApplicationProjectEvent) => Effect.Effect<void, ProjectStoreV2Error>;
    readonly get: (
      projectId: ProjectId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<ProjectRow>, ProjectStoreV2Error>;
    readonly list: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
      readonly includeDeleted?: boolean;
    }) => Effect.Effect<ReadonlyArray<ProjectRow>, ProjectStoreV2Error>;
    /** Workspace roots match by exact string; callers normalize before asking. */
    readonly findActiveByWorkspaceRoot: (
      workspaceRoot: string,
    ) => Effect.Effect<Option.Option<ProjectRow>, ProjectStoreV2Error>;
    readonly lastRecordedWorkspaceRoot: (
      projectId: ProjectId,
    ) => Effect.Effect<string | null, ProjectStoreV2Error>;
    readonly getShell: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectStoreV2Error>;
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, ProjectStoreV2Error>;
  }
>()("t3/orchestration-v2/ProjectStore/ProjectStoreV2") {}

/** @public */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const encodeRow = Schema.encodeEffect(ProjectDbRow);

  const SelectRequest = Schema.Struct({
    projectId: Schema.optional(ProjectId),
    projectIds: Schema.optional(Schema.Array(ProjectId)),
    workspaceRoot: Schema.optional(Schema.String),
    includeDeleted: Schema.Boolean,
  });
  const projectColumns = sql`
    project.project_id AS "projectId",
    project.title,
    project.has_custom_title AS "hasCustomTitle",
    project.workspace_root AS "workspaceRoot",
    project.default_model_selection_json AS "defaultModelSelection",
    project.default_thread_env_mode AS "defaultThreadEnvMode",
    project.auto_pull AS "autoPull",
    project.favicon_path AS "faviconPath",
    project.project_icon_json AS "projectIcon",
    project.scripts_json AS "scripts",
    project.tracked_folders_json AS "trackedFolders",
    project.pinned_at AS "pinnedAt",
    project.archived_at AS "archivedAt",
    project.created_at AS "createdAt",
    project.updated_at AS "updatedAt",
    project.deleted_at AS "deletedAt"
  `;
  const projectFilter = (request: typeof SelectRequest.Encoded) => sql`
    WHERE ${sql.and([
      ...(request.includeDeleted ? [] : [sql`project.deleted_at IS NULL`]),
      ...(request.projectId === undefined ? [] : [sql`project.project_id = ${request.projectId}`]),
      ...(request.projectIds === undefined
        ? []
        : [sql.in("project.project_id", request.projectIds)]),
      ...(request.workspaceRoot === undefined
        ? []
        : [sql`project.workspace_root = ${request.workspaceRoot}`]),
    ])}
    ORDER BY project.created_at ASC, project.project_id ASC
  `;
  const selectRows = SqlSchema.findAll({
    Request: SelectRequest,
    Result: ProjectDbRow,
    execute: (request) => sql`
      SELECT ${projectColumns} FROM projection_projects project ${projectFilter(request)}
    `,
  });
  // Shells carry the authoritative Lead binding, read in the same query as their rows.
  const selectShellRows = SqlSchema.findAll({
    Request: SelectRequest,
    Result: ProjectShellDbRow,
    execute: (request) => sql`
      SELECT ${projectColumns},
        lead.lead_thread_id AS "leadThreadId", lead.revision AS "leadRevision"
      FROM projection_projects project
      LEFT JOIN project_leads lead ON lead.project_id = project.project_id
      ${projectFilter(request)}
    `,
  });

  const upsertRow = (row: ProjectRow) =>
    encodeRow(row).pipe(
      Effect.flatMap(
        (encoded) => sql`
          INSERT INTO projection_projects (
            project_id,
            title,
            has_custom_title,
            workspace_root,
            default_model_selection_json,
            default_thread_env_mode,
            auto_pull,
            favicon_path,
            project_icon_json,
            scripts_json,
            tracked_folders_json,
            pinned_at,
            archived_at,
            created_at,
            updated_at,
            deleted_at
          )
          VALUES (
            ${encoded.projectId},
            ${encoded.title},
            ${encoded.hasCustomTitle},
            ${encoded.workspaceRoot},
            ${encoded.defaultModelSelection},
            ${encoded.defaultThreadEnvMode},
            ${encoded.autoPull},
            ${encoded.faviconPath},
            ${encoded.projectIcon},
            ${encoded.scripts},
            ${encoded.trackedFolders},
            ${encoded.pinnedAt},
            ${encoded.archivedAt},
            ${encoded.createdAt},
            ${encoded.updatedAt},
            ${encoded.deletedAt}
          )
          ON CONFLICT (project_id)
          DO UPDATE SET
            title = CASE
              WHEN projection_projects.has_custom_title = 1 AND excluded.has_custom_title = 0
                THEN projection_projects.title
              ELSE excluded.title
            END,
            has_custom_title = MAX(projection_projects.has_custom_title, excluded.has_custom_title),
            workspace_root = excluded.workspace_root,
            default_model_selection_json = excluded.default_model_selection_json,
            default_thread_env_mode = excluded.default_thread_env_mode,
            auto_pull = excluded.auto_pull,
            favicon_path = excluded.favicon_path,
            project_icon_json = excluded.project_icon_json,
            scripts_json = excluded.scripts_json,
            tracked_folders_json = excluded.tracked_folders_json,
            pinned_at = excluded.pinned_at,
            archived_at = excluded.archived_at,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
        `,
      ),
    );

  const mapError =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError((cause) => new ProjectStoreV2Error({ operation, cause })));

  const get: ProjectStoreV2["Service"]["get"] = (projectId, options) =>
    selectRows({ projectId, includeDeleted: options?.includeDeleted === true }).pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
      mapError("get"),
    );

  const list: ProjectStoreV2["Service"]["list"] = (options) =>
    selectRows({
      ...(options?.projectIds === undefined ? {} : { projectIds: options.projectIds }),
      includeDeleted: options?.includeDeleted === true,
    }).pipe(NodeSqliteClient.readOnly, mapError("list"));

  const findActiveByWorkspaceRoot: ProjectStoreV2["Service"]["findActiveByWorkspaceRoot"] = (
    workspaceRoot,
  ) =>
    selectRows({ workspaceRoot, includeDeleted: false }).pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
      mapError("findActiveByWorkspaceRoot"),
    );

  const apply: ProjectStoreV2["Service"]["apply"] = Effect.fn("ProjectStoreV2.apply")(
    function* (event) {
      if (event.type === "project.created") {
        const payload = event.payload;
        return yield* upsertRow({
          projectId: payload.projectId,
          title: payload.title,
          hasCustomTitle: false,
          workspaceRoot: payload.workspaceRoot,
          defaultModelSelection: payload.defaultModelSelection,
          defaultThreadEnvMode: payload.defaultThreadEnvMode ?? null,
          autoPull: false,
          faviconPath: payload.faviconPath ?? null,
          projectIcon: payload.projectIcon ?? null,
          scripts: payload.scripts,
          trackedFolders: payload.trackedFolders ?? [],
          pinnedAt: null,
          archivedAt: null,
          createdAt: payload.createdAt,
          updatedAt: payload.updatedAt,
          deletedAt: null,
        }).pipe(mapError("apply"));
      }
      const existing = yield* get(event.payload.projectId, { includeDeleted: true });
      if (Option.isNone(existing)) return;
      const row = existing.value;
      if (event.type === "project.deleted") {
        return yield* upsertRow({
          ...row,
          deletedAt: event.payload.deletedAt,
          updatedAt: event.payload.deletedAt,
        }).pipe(mapError("apply"));
      }
      const payload = event.payload;
      yield* upsertRow({
        ...row,
        ...(payload.title === undefined ? {} : { title: payload.title, hasCustomTitle: true }),
        ...(payload.workspaceRoot === undefined ? {} : { workspaceRoot: payload.workspaceRoot }),
        ...(payload.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: payload.defaultModelSelection }),
        ...(payload.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: payload.defaultThreadEnvMode }),
        ...(payload.autoPull === undefined ? {} : { autoPull: payload.autoPull }),
        ...(payload.faviconPath === undefined ? {} : { faviconPath: payload.faviconPath }),
        ...(payload.projectIcon === undefined ? {} : { projectIcon: payload.projectIcon }),
        ...(payload.scripts === undefined ? {} : { scripts: payload.scripts }),
        ...(payload.trackedFolders === undefined ? {} : { trackedFolders: payload.trackedFolders }),
        ...(payload.pinnedAt === undefined ? {} : { pinnedAt: payload.pinnedAt }),
        ...(payload.archivedAt === undefined ? {} : { archivedAt: payload.archivedAt }),
        updatedAt: payload.updatedAt,
      }).pipe(mapError("apply"));
    },
  );

  return ProjectStoreV2.of({
    apply,
    get,
    list,
    findActiveByWorkspaceRoot,
    lastRecordedWorkspaceRoot: Effect.fn("ProjectStoreV2.lastRecordedWorkspaceRoot")(
      (projectId: ProjectId) =>
        sql<{ workspaceRoot: string }>`
      SELECT json_extract(payload_json, '$.workspaceRoot') AS workspaceRoot
      FROM orchestration_events
      WHERE aggregate_kind = 'project' AND stream_id = ${projectId}
        AND event_type IN ('project.created', 'project.meta-updated')
        AND json_type(payload_json, '$.workspaceRoot') = 'text'
      ORDER BY stream_version DESC
      LIMIT 1
    `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows[0]?.workspaceRoot ?? null),
          mapError("last-recorded-workspace-root"),
        ),
    ),
    getShell: Effect.fn("ProjectStoreV2.getShell")(function* (projectId) {
      const [row] = yield* selectShellRows({ projectId, includeDeleted: false }).pipe(
        NodeSqliteClient.readOnly,
        mapError("get-shell"),
      );
      if (row === undefined) return Option.none();
      const associations = yield* readProjectAssociationsForShells(sql, [projectId]).pipe(
        mapError("get-shell"),
      );
      return Option.some(toShell(row, associations.get(projectId)));
    }),
    listShells: Effect.fn("ProjectStoreV2.listShells")(function* (options) {
      const rows = yield* selectShellRows({
        ...(options?.projectIds === undefined ? {} : { projectIds: options.projectIds }),
        includeDeleted: false,
      }).pipe(NodeSqliteClient.readOnly, mapError("list-shells"));
      const associations = yield* readProjectAssociationsForShells(sql, options?.projectIds).pipe(
        mapError("list-shells"),
      );
      return rows.map((row) => toShell(row, associations.get(row.projectId)));
    }),
  });
});

export const layer = Layer.effect(ProjectStoreV2, make);

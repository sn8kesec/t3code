import {
  CommandId,
  type EnvironmentId,
  type ProjectAssociationMutation,
  type ProjectAssociationRequest,
  type ProjectAssociationStatus,
  isRuntimeModeAbove,
  type OrchestrationV2DomainEvent,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  PROJECT_TRACKED_FOLDERS_MAX,
  ProjectId,
  type ProjectLead,
  type ProjectLeadCandidate,
  type ProjectLeadCandidates,
  type ProjectLeadCandidatesInput,
  type ProjectLeadDecision,
  type Project,
  type ProjectCreatePayload,
  type ProjectTrackedFolder,
  type ProjectUpdatePayload,
  type ProjectSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import { isWslSharePath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { withCommandMetrics } from "../observability/Metrics.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  decodeProjectCommandRejection,
  encodeProjectCommandRejection,
  planProjectCommand,
  type ProjectCommand,
} from "../orchestration-v2/ProjectCommands.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  attachProjectMember,
  insertProjectAssociation,
  readProjectAssociation,
  projectAssociationFields,
  readProjectAssociationsForShells,
  readProjectMemberAssociation,
  sameProjectAssociation,
} from "../orchestration-v2/ProjectAssociations.ts";
import {
  backupProjectLeadDecision,
  makeProjectLeadFallbackEvent,
  makeProjectLeadThread,
  type ProjectLeadModel,
  readProjectLead,
  transitionProjectLead,
} from "../orchestration-v2/ProjectLeads.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../orchestration-v2/ThreadDeletion.ts";
import * as ServerSettings from "../serverSettings.ts";
import { deletedProjectOverridePatch } from "../provider/ProjectSettingsOverrideSweep.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import { makeIsWorktreeContainer } from "./worktreeContainer.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  discoverFolders,
  mergeProjectFolders,
  projectFolders,
  sameProjectFolders,
} from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

export interface ProjectCreateInput extends ProjectCreatePayload {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
}

export interface ProjectUpdateInput extends ProjectUpdatePayload {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  /** Added to, and removed by path from, the list the project has when the update commits. */
  readonly trackFolders?: ReadonlyArray<ProjectTrackedFolder> | undefined;
  readonly untrackFolders?: ReadonlyArray<string> | undefined;
}

export interface ProjectBootstrapInput extends ProjectCreateInput {}

export interface ProjectDeleteInput {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly force?: boolean;
}

export class ProjectNotFoundError extends Schema.TaggedError<ProjectNotFoundError>()(
  "ProjectNotFoundError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project ${this.projectId} was not found.`;
  }
}

export class ProjectConflictError extends Schema.TaggedError<ProjectConflictError>()(
  "ProjectConflictError",
  {
    projectId: ProjectId,
    workspaceRoot: Schema.String,
    conflictingProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Workspace ${this.workspaceRoot} already belongs to project ${this.conflictingProjectId}.`;
  }
}

export class ProjectNotEmptyError extends Schema.TaggedError<ProjectNotEmptyError>()(
  "ProjectNotEmptyError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project ${this.projectId} is not empty.`;
  }
}

/** A change the project's rules refuse, such as an invalid script ID: the caller's input is wrong, nothing failed. */
export class ProjectInvalidError extends Schema.TaggedError<ProjectInvalidError>()(
  "ProjectInvalidError",
  { projectId: ProjectId, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ProjectOperationError extends Schema.TaggedError<ProjectOperationError>()(
  "ProjectOperationError",
  {
    operation: Schema.Literals([
      "normalize-workspace",
      "read-project",
      "list-projects",
      "list-threads",
      "delete-thread",
      "dispatch-project-command",
      "read-lead",
      "update-lead",
    ]),
    projectId: Schema.optional(ProjectId),
    workspaceRoot: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project operation '${this.operation}' failed${this.projectId === undefined ? "" : ` for ${this.projectId}`}.`;
  }
}

export type ProjectServiceError =
  | ProjectNotFoundError
  | ProjectConflictError
  | ProjectNotEmptyError
  | ProjectInvalidError
  | ProjectOperationError;

export class ProjectService extends Context.Service<
  ProjectService,
  {
    readonly create: (input: ProjectCreateInput) => Effect.Effect<Project, ProjectServiceError>;
    readonly bootstrap: (
      input: ProjectBootstrapInput,
    ) => Effect.Effect<
      { readonly project: Project; readonly created: boolean },
      ProjectServiceError
    >;
    readonly changeAssociation: (
      environmentId: EnvironmentId,
      input: ProjectAssociationMutation,
      memberReceipt?: ProjectAssociationStatus,
    ) => Effect.Effect<ProjectAssociationStatus, ProjectServiceError>;
    readonly getAssociation: (
      requestId: CommandId,
    ) => Effect.Effect<ProjectAssociationStatus | null, ProjectServiceError>;
    readonly update: (input: ProjectUpdateInput) => Effect.Effect<Project, ProjectServiceError>;
    readonly delete: (input: ProjectDeleteInput) => Effect.Effect<Project, ProjectServiceError>;
    readonly getLead: (projectId: ProjectId) => Effect.Effect<ProjectLead, ProjectServiceError>;
    readonly listLeadCandidates: (
      input: ProjectLeadCandidatesInput,
    ) => Effect.Effect<
      Omit<ProjectLeadCandidates, "ownerEnvironmentId" | "version">,
      ProjectServiceError
    >;
    readonly ensureLead: (input: {
      readonly projectId: ProjectId;
      readonly resolveModel: (
        project: ProjectStore.ProjectRow,
      ) => Effect.Effect<ProjectLeadModel | null, ProjectServiceError>;
    }) => Effect.Effect<ProjectLead, ProjectServiceError>;
    readonly decideLead: (input: {
      readonly projectId: ProjectId;
      readonly revision: number;
      readonly decision: ProjectLeadDecision;
    }) => Effect.Effect<ProjectLead, ProjectServiceError>;
    readonly listLeadWorkers: (input: {
      readonly projectId: ProjectId;
      readonly leadThreadId: ThreadId;
      readonly threadId?: ThreadId;
      readonly after: number;
      readonly limit: number;
    }) => Effect.Effect<
      ReadonlyArray<{
        readonly threadId: ThreadId;
        readonly position: number;
        readonly workspace: "shared" | "unprepared" | "worktree";
      }>,
      ProjectServiceError
    >;
    readonly getById: (
      projectId: ProjectId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<Project>, ProjectOperationError>;
    readonly getByWorkspaceRoot: (
      workspaceRoot: string,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<Project>, ProjectOperationError>;
    /**
     * Where to scan `cwd`'s workspace inventory. A thread's removed managed worktree scans its
     * project, which turn start recreates the worktree from; anything else, or a failure, is `cwd`.
     */
    readonly workspaceScanDirectory: (cwd: string) => Effect.Effect<string>;
    readonly snapshot: Effect.Effect<ProjectSnapshot, ProjectOperationError>;
    /**
     * A page of active projects in creation order, each with its repository
     * identity resolved, so a caller can match projects by repository.
     */
    readonly listPage: (input: {
      readonly cursor: number;
      readonly limit: number;
    }) => Effect.Effect<
      { readonly projects: ReadonlyArray<Project>; readonly nextCursor: number | null },
      ProjectOperationError
    >;
    readonly getShell: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectOperationError>;
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, ProjectOperationError>;
  }
>()("t3/project/ProjectService") {}

const FOLDER_SYNC_INTERVAL_MS = 30_000;

export const make = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const threadProjections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const legacyImporter = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const isWorktreeContainer = yield* makeIsWorktreeContainer.pipe(
    Effect.provide(ProcessRunner.layer),
  );
  const scope = yield* Effect.scope;
  const workspaceLocks = yield* KeyedLock.make<string>();

  const toProject = (
    row: ProjectStore.ProjectRow,
    enrichment: ProjectEnrichmentService.ProjectEnrichment | null,
  ): Project => ({
    id: row.projectId,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity: enrichment?.repositoryIdentity ?? null,
    faviconPath: row.faviconPath ?? enrichment?.faviconPath ?? null,
    defaultModelSelection: row.defaultModelSelection,
    defaultThreadEnvMode: row.defaultThreadEnvMode,
    autoPull: row.autoPull,
    projectIcon: row.projectIcon,
    scripts: row.scripts,
    trackedFolders: row.trackedFolders,
    pinnedAt: row.pinnedAt,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  });

  // Clients read `trackedFolders` off the project, so the stored list is brought back in step
  // with the disk when a project is read, at most this often. Server work reads the disk itself.
  const folderSyncDue = new Map<ProjectId, number>();
  const syncFolders = Effect.fn("ProjectService.syncFolders")(function* (
    row: ProjectStore.ProjectRow,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if ((folderSyncDue.get(row.projectId) ?? 0) > now) return;
    folderSyncDue.set(row.projectId, now + FOLDER_SYNC_INTERVAL_MS);
    const discovered = yield* discoverFolders(row.workspaceRoot).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (sameProjectFolders(mergeProjectFolders(discovered, row.trackedFolders), row.trackedFolders))
      return;
    const command = {
      type: "project.meta.update",
      commandId: CommandId.make(`project-folders:${row.projectId}:${now}`),
      projectId: row.projectId,
    } as const;
    // `row` was read before the scan: an update since then may have added or removed a folder.
    yield* commit(command, (current) => {
      if (current?.deletedAt !== null || current.workspaceRoot !== row.workspaceRoot)
        return Effect.succeed(null);
      const trackedFolders = mergeProjectFolders(discovered, current.trackedFolders);
      return Effect.succeed(
        sameProjectFolders(trackedFolders, current.trackedFolders)
          ? null
          : { ...command, trackedFolders },
      );
    });
  });

  const hydrate = Effect.fn("ProjectService.hydrate")(function* (row: ProjectStore.ProjectRow) {
    if (row.deletedAt === null) {
      yield* syncFolders(row).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
    }
    const enrichment =
      row.deletedAt === null
        ? yield* projectEnrichment.getAvailable(row.workspaceRoot)
        : yield* projectEnrichment.peek(row.workspaceRoot);
    const associations = yield* readProjectAssociationsForShells(sql, [row.projectId]).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectOperationError({ operation: "read-project", projectId: row.projectId, cause }),
      ),
    );
    return {
      ...toProject(row, enrichment),
      ...projectAssociationFields(associations.get(row.projectId)),
    };
  });

  const readRow = (projectId: ProjectId, options?: { readonly includeDeleted?: boolean }) =>
    projects
      .get(projectId, options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
        ),
      );

  const normalizeWorkspaceRoot = (input: {
    readonly projectId?: ProjectId;
    readonly workspaceRoot: string;
    readonly createIfMissing?: boolean;
  }) =>
    workspacePaths
      .normalizeWorkspaceRoot(input.workspaceRoot, {
        createIfMissing: input.createIfMissing ?? false,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectOperationError({
              operation: "normalize-workspace",
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              workspaceRoot: input.workspaceRoot,
              cause,
            }),
        ),
      );

  const rejectWorktreeContainer = Effect.fn("ProjectService.rejectWorktreeContainer")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    if (!(yield* isWorktreeContainer(workspaceRoot))) return;
    return yield* new ProjectInvalidError({
      projectId,
      detail: `${workspaceRoot} holds a repository's worktrees but is not a checkout itself. Add one of its worktrees as the project instead.`,
    });
  });
  // A folder may be missing from disk: it shows as missing until it is restored or removed.
  const withDiscovered = (workspaceRoot: string, added: ReadonlyArray<ProjectTrackedFolder>) =>
    projectFolders({ workspaceRoot, trackedFolders: added }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const normalizeTrackedFolders = Effect.fn("ProjectService.normalizeTrackedFolders")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
    folders: ReadonlyArray<ProjectTrackedFolder>,
    known: ReadonlyArray<ProjectTrackedFolder> = [],
  ) {
    const invalid = (detail: string) => Effect.fail(new ProjectInvalidError({ projectId, detail }));
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    // Compared by what a symlink points at, so an alias cannot pass for another folder.
    const realRoot = yield* realPath(workspaceRoot);
    const normalized: Array<ProjectTrackedFolder> = [];
    const seen = new Set<string>();
    // The server finds the repositories inside the project folder itself; callers add the rest.
    for (const folder of folders.filter((entry) => entry.discovered !== true)) {
      if (!path.isAbsolute(folder.path)) {
        return yield* invalid(`Tracked folder '${folder.path}' must be an absolute path.`);
      }
      const folderPath = path.resolve(folder.path);
      const real = yield* realPath(folderPath);
      if (isWithinRoot(path, workspaceRoot, folderPath) || isWithinRoot(path, realRoot, real)) {
        return yield* invalid(
          folderPath === workspaceRoot || real === realRoot
            ? "The project's own folder is always part of it; track other folders."
            : `Tracked folder '${folderPath}' contains the project's own folder.`,
        );
      }
      if (seen.has(real)) {
        return yield* invalid(`Tracked folder '${folderPath}' is listed twice.`);
      }
      seen.add(real);
      normalized.push({ path: folderPath, name: folder.name });
    }
    if (normalized.length > PROJECT_TRACKED_FOLDERS_MAX) {
      return yield* invalid(
        `A project tracks at most ${PROJECT_TRACKED_FOLDERS_MAX} added folders; ${normalized.length} were given.`,
      );
    }
    // Only a folder being added has to be there: one already tracked may have gone missing since.
    return yield* Effect.forEach(
      normalized.filter((folder) => !known.some((existing) => existing.path === folder.path)),
      (folder) =>
        fileSystem.stat(folder.path).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.orElseSucceed(() => false),
          Effect.flatMap((isFolder) =>
            isFolder ? Effect.void : invalid(`'${folder.path}' is not a folder on this machine.`),
          ),
        ),
      { discard: true },
    ).pipe(Effect.andThen(withDiscovered(workspaceRoot, normalized)));
  });

  // Git for Windows can't trust an index written inside the distro and rereads every file across the
  // share, so git status can hit its timeout. Checked before normalizing, which already stats the share.
  const rejectWslSharePath = Effect.fn("ProjectService.rejectWslSharePath")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    if (!isWslSharePath(workspaceRoot) || !(yield* HostProcess.isWindows)) return;
    return yield* new ProjectInvalidError({
      projectId,
      detail: `${workspaceRoot.trim()} is inside WSL. Add it to the WSL backend instead of the Windows one.`,
    });
  });

  const commit = Effect.fn("ProjectService.commit")(function* (
    initial: ProjectCommand,
    // Decides the command from the row as it is under the project's lock; null commits nothing.
    // It must keep the command's type and workspace root, which pick the locks.
    refine?: (
      current: ProjectStore.ProjectRow | undefined,
    ) => Effect.Effect<ProjectCommand | null, ProjectServiceError>,
    // Runs under the same lock only when this call commits, so retries skip it and writes keep
    // the commit order.
    onCommitted?: Effect.Effect<void, ProjectOperationError>,
    memberAssociation?: ProjectAssociationRequest,
  ) {
    const { projectId } = initial;
    const dispatchError = (cause: unknown) =>
      new ProjectOperationError({ operation: "dispatch-project-command", projectId, cause });
    const workspaceRoot = initial.type === "project.delete" ? undefined : initial.workspaceRoot;
    const planAndCommit = Effect.gen(function* () {
      const project = Option.getOrUndefined(yield* readRow(projectId, { includeDeleted: true }));
      let command = initial;
      if (refine !== undefined) {
        const refined = yield* Effect.exit(refine(project));
        if (Exit.isFailure(refined)) return { refused: refined.cause };
        if (refined.value === null) return null;
        command = refined.value;
      }
      const workspaceOwner =
        workspaceRoot === undefined
          ? undefined
          : Option.getOrUndefined(
              yield* projects
                .findActiveByWorkspaceRoot(workspaceRoot)
                .pipe(Effect.mapError(dispatchError)),
            );
      const now = yield* DateTime.now;
      const eventId = yield* idAllocator.allocate
        .event({ commandId: command.commandId })
        .pipe(Effect.mapError(dispatchError));
      const planned = planProjectCommand({
        command,
        state: { project, workspaceOwner },
        eventId,
        now,
      });
      if (Result.isSuccess(planned)) {
        const restoreThreadId =
          command.type === "project.meta.update" && command.archived === false
            ? ((yield* readProjectLead(sql, projectId))?.threadId ?? undefined)
            : undefined;
        const write = eventSink.commitProjectCommand({
          commandId: command.commandId,
          projectId,
          commandType: command.type,
          acceptedAt: now,
          event: planned.success,
          ...(memberAssociation === undefined ? {} : { memberAssociation }),
          ...(restoreThreadId === undefined ? {} : { restoreThreadId }),
        });
        const { receipt, committed } = yield* restoreThreadId === undefined
          ? write
          : threadCommands.withLock(restoreThreadId, write);
        if (committed && onCommitted !== undefined) yield* onCommitted;
        return { receipt };
      }
      const receipt = yield* eventSink.commitRejectedProjectCommand({
        commandId: command.commandId,
        projectId,
        commandType: command.type,
        rejectedAt: now,
        error: encodeProjectCommandRejection(planned.failure),
      });
      return { receipt };
    });
    const outcome = yield* threadCommands
      .withProjectLock(
        projectId,
        workspaceRoot === undefined
          ? planAndCommit
          : workspaceLocks.withLock(workspaceRoot, planAndCommit),
      )
      .pipe(Effect.mapError(dispatchError));
    if (outcome === null) return;
    if ("refused" in outcome) return yield* Effect.failCause(outcome.refused);
    const { receipt } = outcome;
    if (receipt.projectId !== projectId || receipt.commandType !== initial.type) {
      return yield* dispatchError(
        `Command ${initial.commandId} was already used by ${receipt.commandType} for ${receipt.projectId}.`,
      );
    }
    // Retries re-plan against their own effects; the first receipt determines the outcome.
    if (receipt.status === "accepted") return;
    const rejection = Option.getOrUndefined(decodeProjectCommandRejection(receipt.error));
    switch (rejection?._tag) {
      case "ProjectWorkspaceConflictError":
        return yield* new ProjectConflictError({
          projectId,
          workspaceRoot: rejection.workspaceRoot,
          conflictingProjectId: rejection.conflictingProjectId,
        });
      case "ProjectCommandMissingProjectError":
        return yield* new ProjectNotFoundError({ projectId });
      case "ProjectCommandInvariantError":
        return yield* new ProjectInvalidError({ projectId, detail: rejection.detail });
      default:
        return yield* dispatchError(
          rejection ?? receipt.error ?? "The command was previously rejected.",
        );
    }
  }, withCommandMetrics);

  const readCommitted = Effect.fn("ProjectService.readCommitted")(function* (projectId: ProjectId) {
    const row = yield* readRow(projectId, { includeDeleted: true });
    if (Option.isNone(row)) {
      return yield* new ProjectOperationError({
        operation: "read-project",
        projectId,
        cause: "The accepted project command did not produce a project row.",
      });
    }
    return yield* hydrate(row.value);
  });

  const getById: ProjectService["Service"]["getById"] = Effect.fn("ProjectService.getById")(
    function* (projectId, options) {
      const row = yield* readRow(projectId, options);
      return Option.isNone(row) ? Option.none() : Option.some(yield* hydrate(row.value));
    },
  );

  const workspaceScanDirectory = Effect.fn("ProjectService.workspaceScanDirectory")(
    function* (cwd: string) {
      if (yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true))) return cwd;
      if (!(yield* isManagedWorktreePath(cwd))) return cwd;
      const snapshot = yield* Effect.flatten(
        threadProjections.readShellSnapshot({ worktreePath: cwd }),
      );
      const thread = [...snapshot.threads, ...snapshot.archivedThreads].find(
        (candidate) => candidate.branch !== null,
      );
      if (thread === undefined) return cwd;
      return Option.getOrUndefined(yield* readRow(thread.projectId))?.workspaceRoot ?? cwd;
    },
    (effect, cwd) => Effect.orElseSucceed(effect, () => cwd),
  );

  const getByWorkspaceRoot: ProjectService["Service"]["getByWorkspaceRoot"] = Effect.fn(
    "ProjectService.getByWorkspaceRoot",
  )(function* (workspaceRoot, options) {
    const normalized = yield* normalizeWorkspaceRoot({ workspaceRoot });
    const row = yield* (
      options?.includeDeleted === true
        ? projects
            .list({ includeDeleted: true })
            .pipe(
              Effect.map((rows) =>
                Option.fromUndefinedOr(rows.find((row) => row.workspaceRoot === normalized)),
              ),
            )
        : projects.findActiveByWorkspaceRoot(normalized)
    ).pipe(
      Effect.mapError((cause) => new ProjectOperationError({ operation: "list-projects", cause })),
    );
    return Option.isNone(row) ? Option.none() : Option.some(yield* hydrate(row.value));
  });

  // Once project settings are folded, project defaults resolve from Settings only, where the app's editor saves them.
  const saveProjectSettings = (
    projectId: ProjectId,
    input: Pick<
      ProjectUpdateInput,
      "scripts" | "defaultModelSelection" | "defaultThreadEnvMode" | "autoPull"
    >,
  ) =>
    input.scripts === undefined &&
    input.defaultModelSelection === undefined &&
    input.defaultThreadEnvMode === undefined &&
    input.autoPull === undefined
      ? Effect.void
      : serverSettings.getSettings.pipe(
          // A patch replaces the project's whole entry, so its other overrides are carried over.
          Effect.flatMap(({ projectSettingsOverrides }) => {
            const entry = {
              ...projectSettingsOverrides[projectId],
              ...(input.scripts === undefined ? {} : { defaultProjectScripts: input.scripts }),
              ...(input.defaultModelSelection == null
                ? {}
                : { defaultModelSelection: input.defaultModelSelection }),
              ...(input.defaultThreadEnvMode == null
                ? {}
                : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
              ...(input.autoPull === undefined ? {} : { defaultAutoPull: input.autoPull }),
            };
            // A cleared project default inherits the machine's setting again.
            if (input.defaultModelSelection === null) delete entry.defaultModelSelection;
            if (input.defaultThreadEnvMode === null) delete entry.defaultThreadEnvMode;
            return serverSettings.updateSettings({
              projectSettingsOverrides: { [projectId]: entry },
            });
          }),
          Effect.asVoid,
          Effect.mapError(
            (cause) =>
              new ProjectOperationError({
                operation: "dispatch-project-command",
                projectId,
                cause,
              }),
          ),
        );

  const createProject = Effect.fn("ProjectService.create")(function* (
    input: ProjectCreateInput,
    memberAssociation?: ProjectAssociationRequest,
  ) {
    yield* rejectWslSharePath(input.projectId, input.workspaceRoot);
    const workspaceRoot = yield* normalizeWorkspaceRoot({
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
      createIfMissing: input.createWorkspaceRootIfMissing ?? false,
    });
    yield* rejectWorktreeContainer(input.projectId, workspaceRoot);
    const trackedFolders = yield* normalizeTrackedFolders(
      input.projectId,
      workspaceRoot,
      input.trackedFolders ?? [],
    );
    yield* commit(
      {
        type: "project.create",
        commandId: input.commandId,
        projectId: input.projectId,
        title: input.title,
        workspaceRoot,
        ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
        trackedFolders,
      },
      undefined,
      saveProjectSettings(input.projectId, { scripts: input.scripts }),
      memberAssociation,
    );
    yield* projectEnrichment.invalidate([workspaceRoot]);
    return yield* readCommitted(input.projectId);
  });

  const create: ProjectService["Service"]["create"] = (input) => createProject(input);

  const getAssociation: ProjectService["Service"]["getAssociation"] = Effect.fn(
    "ProjectService.getAssociation",
  )((requestId) =>
    readProjectAssociation(sql, requestId).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => new ProjectOperationError({ operation: "read-project", cause })),
    ),
  );

  const changeAssociation: ProjectService["Service"]["changeAssociation"] = Effect.fn(
    "ProjectService.changeAssociation",
  )(function* (environmentId, input, memberReceipt) {
    const side =
      input.action === "reserve" || input.action === "confirm" || input.action === "closeHome"
        ? "home"
        : "member";
    const local = input[side];
    const projectId = local.projectId;
    const invalid = (detail: string) => new ProjectInvalidError({ projectId, detail });
    const mapError = (cause: unknown) =>
      new ProjectOperationError({ operation: "dispatch-project-command", projectId, cause });
    if (
      local.environmentId !== environmentId ||
      input.home.environmentId === input.member.environmentId
    ) {
      return yield* invalid("The project association belongs to different environments.");
    }

    const readCurrent = readProjectAssociation(sql, input.requestId).pipe(
      Effect.filterOrFail(
        (current) => current === null || sameProjectAssociation(current, input),
        () => invalid("The association request already names different projects."),
      ),
    );

    if (input.action === "createMember") {
      const current = yield* readCurrent.pipe(
        Effect.catchTags({ SqlError: (cause) => Effect.fail(mapError(cause)) }),
      );
      if (current !== null) {
        if (current.state === "attached") {
          const workspaceRoot = yield* normalizeWorkspaceRoot({
            projectId,
            workspaceRoot: input.project.workspaceRoot,
          });
          const project = yield* readRow(projectId);
          if (Option.isNone(project) || project.value.workspaceRoot !== workspaceRoot)
            return yield* invalid("The retry must use the original project checkout.");
        }
        return current;
      }
      const commandId = CommandId.make(`project-member:${input.requestId}`);
      const result = yield* Effect.result(
        createProject({ ...input.project, commandId, projectId }, input),
      );
      const recorded = yield* readCurrent.pipe(
        Effect.catchTags({ SqlError: (cause) => Effect.fail(mapError(cause)) }),
      );
      if (recorded !== null) return recorded;
      if (Result.isFailure(result)) return yield* result.failure;
      return yield* invalid("The project was not registered with this association.");
    }

    return yield* threadCommands
      .withProjectLock(
        projectId,
        eventSink.commitProjectAssociation({
          projectId,
          requestId: input.requestId,
          change: Effect.gen(function* () {
            const current = yield* readCurrent;
            if (input.action === "reserve") {
              if (current !== null) return current;
              const lead = yield* readProjectLead(sql, projectId);
              const [member] = yield* sql`SELECT 1 FROM project_association_requests
          WHERE local_project_id = ${projectId} AND side = 'member' AND state = 'attached'`;
              const [otherRequest] = yield* sql<{
                readonly request_id: CommandId;
              }>`SELECT request_id FROM project_association_requests
          WHERE local_project_id = ${projectId} AND side = 'home' AND state IN ('reserved', 'confirmed')
            AND member_environment_id = ${input.member.environmentId}
            AND member_project_id = ${input.member.projectId}`;
              if (
                lead === null ||
                lead.revision !== input.leadRevision ||
                lead.availability === "archived" ||
                member !== undefined
              ) {
                return yield* invalid(
                  "The home project changed or already has a conflicting association.",
                );
              }
              if (otherRequest !== undefined) {
                const existing = yield* readProjectAssociation(sql, otherRequest.request_id);
                if (existing !== null) return existing;
              }
              return yield* insertProjectAssociation(sql, input, {
                side: "home",
                state: "reserved",
              });
            }
            if (input.action === "attach") {
              if (current !== null) return current;
              const attached = yield* attachProjectMember(sql, input, input.leadRevision);
              if (attached === null)
                return yield* invalid(
                  "The destination project changed or already belongs to an association.",
                );
              return attached;
            }
            if (input.action === "cancelMember") {
              return (
                current ??
                (yield* insertProjectAssociation(sql, input, {
                  side: "member",
                  state: "cancelled",
                }))
              );
            }
            if (current === null)
              return yield* invalid("The project association request was not found.");

            if (input.action === "detachMember") {
              if (current.state !== "attached") return current;
              yield* sql`UPDATE project_association_requests SET state = 'detached'
          WHERE request_id = ${input.requestId}`;
              yield* sql`UPDATE project_leads SET state = 'needs_adoption', revision = revision + 1
          WHERE project_id = ${projectId} AND EXISTS (
            SELECT 1 FROM projection_projects WHERE project_id = ${projectId} AND deleted_at IS NULL
          )`;
              return { ...current, state: "detached" } satisfies ProjectAssociationStatus;
            }

            if (current.state === "cancelled") return current;
            const expected = input.action === "confirm" ? "attached" : null;
            if (
              memberReceipt === undefined ||
              !sameProjectAssociation(memberReceipt, input) ||
              (expected === null
                ? memberReceipt.state !== "cancelled" && memberReceipt.state !== "detached"
                : memberReceipt.state !== expected)
            ) {
              return yield* invalid("The destination has not confirmed this outcome.");
            }
            const state = input.action === "confirm" ? "confirmed" : "cancelled";
            yield* sql`UPDATE project_association_requests SET state = ${state}
        WHERE request_id = ${input.requestId}`;
            return { ...current, state } satisfies ProjectAssociationStatus;
          }).pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(mapError(cause)) })),
        }),
      )
      .pipe(
        Effect.catchTags({
          EventSinkWriteError: (cause) => Effect.fail(mapError(cause)),
          EventSinkStreamError: (cause) => Effect.fail(mapError(cause)),
        }),
      );
  });

  const update: ProjectService["Service"]["update"] = Effect.fn("ProjectService.update")(
    function* (input) {
      const existing = yield* readRow(input.projectId);
      if (Option.isNone(existing)) {
        return yield* new ProjectNotFoundError({ projectId: input.projectId });
      }
      const previousRoot = existing.value.workspaceRoot;
      if (input.workspaceRoot !== undefined && input.workspaceRoot !== previousRoot) {
        yield* rejectWslSharePath(input.projectId, input.workspaceRoot);
      }
      const workspaceRoot =
        input.workspaceRoot === undefined
          ? previousRoot
          : yield* normalizeWorkspaceRoot({
              projectId: input.projectId,
              workspaceRoot: input.workspaceRoot,
            });
      if (workspaceRoot !== previousRoot) {
        yield* rejectWorktreeContainer(input.projectId, workspaceRoot);
      }
      const command = {
        type: "project.meta.update",
        commandId: input.commandId,
        projectId: input.projectId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(workspaceRoot === previousRoot ? {} : { workspaceRoot }),
        ...(input.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: input.defaultModelSelection }),
        ...(input.autoPull === undefined ? {} : { autoPull: input.autoPull }),
        ...(input.projectIcon === undefined ? {} : { projectIcon: input.projectIcon }),
        ...(input.faviconPath === undefined ? {} : { faviconPath: input.faviconPath }),
        ...(input.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
        ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
        ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
        ...(input.archived === undefined ? {} : { archived: input.archived }),
      } as const;
      // Checked against the row under the lock: an update that ran meanwhile may have moved the
      // project's folder or changed what it tracks.
      yield* commit(
        command,
        Effect.fnUntraced(function* (current) {
          if (current === undefined || current.deletedAt !== null) return command;
          const root = command.workspaceRoot ?? current.workspaceRoot;
          // Moving the project's folder re-checks the folders it keeps tracking.
          const untracked = new Set(
            (input.untrackFolders ?? []).map((entry) => path.resolve(entry)),
          );
          const tracking = input.trackFolders ?? [];
          if (
            input.trackedFolders === undefined &&
            untracked.size === 0 &&
            tracking.length === 0 &&
            root === current.workspaceRoot
          )
            return command;
          const listed: ReadonlyArray<ProjectTrackedFolder> =
            input.trackedFolders ?? current.trackedFolders;
          const kept = listed.filter(
            (folder) => folder.discovered !== true && !untracked.has(path.resolve(folder.path)),
          );
          const trackedFolders = yield* normalizeTrackedFolders(
            input.projectId,
            root,
            [
              ...kept,
              ...tracking.filter(
                (folder) =>
                  !kept.some((entry) => path.resolve(entry.path) === path.resolve(folder.path)),
              ),
            ],
            current.trackedFolders,
          );
          return { ...command, trackedFolders };
        }),
        saveProjectSettings(input.projectId, input),
      );
      if (workspaceRoot !== previousRoot || input.faviconPath !== undefined) {
        yield* projectEnrichment.invalidate([previousRoot, workspaceRoot]);
      }
      return yield* readCommitted(input.projectId);
    },
  );

  const bootstrap: ProjectService["Service"]["bootstrap"] = Effect.fn("ProjectService.bootstrap")(
    function* (input) {
      const existing = yield* getByWorkspaceRoot(input.workspaceRoot);
      if (Option.isSome(existing)) return { project: existing.value, created: false };
      return { project: yield* create(input), created: true };
    },
  );

  const deleteChildThread = Effect.fn("ProjectService.deleteChildThread")(function* (
    input: ProjectDeleteInput,
    threadId: ThreadId,
  ) {
    yield* legacyImporter.ensureTranscript(threadId);
    const projection = yield* threadProjections.getThreadRecords(threadId, [
      "runs",
      "attempts",
      "nodes",
      "runtimeRequests",
      "subagents",
      "providerSessions",
    ]);
    if (projection.thread.deletedAt !== null || projection.thread.projectId !== input.projectId) {
      return;
    }
    const command = {
      type: "thread.delete" as const,
      commandId: CommandId.make(`${input.commandId}:delete-thread:${threadId}`),
      threadId,
    };
    const now = yield* DateTime.now;
    const plan = yield* planThreadDeletion({
      command,
      projection,
      attachmentIds: yield* threadProjections.getThreadAttachmentIds(threadId),
      now,
      idAllocator,
    });
    const committed = yield* eventSink.commitCommand({
      commandId: command.commandId,
      commandType: command.type,
      threadId,
      acceptedAt: now,
      events: plan.events,
      effects: plan.effects,
    });
    if (
      committed.receipt.threadId !== command.threadId ||
      committed.receipt.commandType !== command.type
    ) {
      return yield* Effect.fail("The thread deletion command ID belongs to a different command.");
    }
    if (committed.receipt.status === "rejected") {
      return yield* Effect.fail(
        committed.receipt.error ?? "Thread deletion was previously rejected.",
      );
    }
  });

  const deleteChildThreads = Effect.fn("ProjectService.deleteChildThreads")(function* (
    input: ProjectDeleteInput,
  ) {
    const { projectId } = input;
    const snapshot = yield* threadProjections
      .getShellSnapshot({ projectId })
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
        ),
      );
    // Newest first: a source deleted while its fork lives keeps the pages that fork shows.
    const projectThreads = [...snapshot.threads, ...snapshot.archivedThreads].sort(
      (a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
    );
    if (projectThreads.length > 0 && input.force !== true) {
      return yield* new ProjectNotEmptyError({ projectId });
    }
    // Delete children durably before the project so a failed cascade can be retried.
    yield* Effect.forEach(
      projectThreads,
      (thread) =>
        threadCommands
          .withDeletionLock(threadCommands.withLock(thread.id, deleteChildThread(input, thread.id)))
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectOperationError({ operation: "delete-thread", projectId, cause }),
            ),
          ),
      { concurrency: 1, discard: true },
    );
  });

  // Best-effort cleanup releases disabled instances kept alive by overrides; crashes have no replay to revisit deletion.
  const clearProjectSettingsOverrides = (projectId: ProjectId) =>
    serverSettings.getSettings.pipe(
      Effect.flatMap(({ projectSettingsOverrides }) =>
        serverSettings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: deletedProjectOverridePatch(projectSettingsOverrides[projectId]),
          },
        }),
      ),
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `Failed to clear settings overrides for deleted project ${projectId}.`,
          cause,
        ),
      ),
    );

  const deleteProject: ProjectService["Service"]["delete"] = Effect.fn("ProjectService.delete")(
    function* (input) {
      const { projectId } = input;
      // Read deleted rows so retries replay receipts and other command ids fail as not found.
      const existing = yield* readRow(projectId, { includeDeleted: true });
      if (Option.isNone(existing)) {
        return yield* new ProjectNotFoundError({ projectId });
      }

      const isFirstDelete = existing.value.deletedAt === null;
      const command = { type: "project.delete", commandId: input.commandId, projectId } as const;
      yield* commit(command, (current) =>
        (current?.deletedAt === null ? deleteChildThreads(input) : Effect.void).pipe(
          Effect.as(command),
        ),
      );
      if (isFirstDelete) {
        yield* clearProjectSettingsOverrides(projectId);
      }
      yield* projectEnrichment.invalidate([existing.value.workspaceRoot]);
      return yield* readCommitted(projectId);
    },
  );

  const leadError =
    (projectId: ProjectId, operation: "read-lead" | "update-lead") => (cause: unknown) =>
      new ProjectOperationError({ operation, projectId, cause });

  const getLead = Effect.fn("ProjectService.getLead")(function* (projectId: ProjectId) {
    const lead = yield* readProjectLead(sql, projectId).pipe(
      Effect.mapError(leadError(projectId, "read-lead")),
    );
    if (lead === null) return yield* new ProjectNotFoundError({ projectId });
    return lead;
  });

  const leadCandidateFilter = (projectId: ProjectId) => sql`
    project_id = ${projectId} AND deleted_at IS NULL
      AND json_extract(payload_json, '$.lineage.parentThreadId') IS NULL
      AND coalesce(json_extract(payload_json, '$.lineage.workflowStep'), 0) = 0
      AND json_extract(payload_json, '$.linkOrigin') IS NULL
  `;

  const leadCandidateVersion = Effect.fn("ProjectService.leadCandidateVersion")(function* (
    projectId: ProjectId,
  ) {
    const [row] = yield* sql<{ readonly candidates: string }>`
      SELECT json_group_array(json_array(thread_id, title, archived_at) ORDER BY thread_id) AS candidates
      FROM orchestration_v2_projection_threads
      WHERE ${leadCandidateFilter(projectId)}
    `;
    return yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(row?.candidates ?? "[]"))
      .pipe(Effect.map(Hex.encode), Effect.mapError(leadError(projectId, "read-lead")));
  });

  const listLeadCandidates: ProjectService["Service"]["listLeadCandidates"] = Effect.fn(
    "ProjectService.listLeadCandidates",
  )(({ projectId, after }) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const lead = yield* getLead(projectId);
          const limit = 50;
          const rows = yield* sql<ProjectLeadCandidate>`
        SELECT thread_id AS "threadId", title, json_extract(payload_json, '$.branch') AS branch,
          updated_at AS "updatedAt", archived_at AS "archivedAt"
        FROM orchestration_v2_projection_threads
        WHERE ${leadCandidateFilter(projectId)} AND thread_id > ${after ?? ""}
        ORDER BY thread_id
        LIMIT ${limit + 1}
      `.pipe(Effect.mapError(leadError(projectId, "read-lead")));
          const candidates = rows.slice(0, limit);
          return {
            projectId,
            revision: lead.revision,
            candidateVersion: yield* leadCandidateVersion(projectId),
            candidates,
            nextAfter: rows.length > limit ? (candidates.at(-1)?.threadId ?? null) : null,
          };
        }),
      )
      .pipe(
        NodeSqliteClient.readOnly,
        Effect.catchTags({
          SqlError: (cause) => Effect.fail(leadError(projectId, "read-lead")(cause)),
        }),
      ),
  );

  const commitLeadThread = Effect.fn("ProjectService.commitLeadThread")(function* (
    lead: ProjectLead,
    thread: OrchestrationV2AppThread,
    mode: "create" | "adopt",
    fallbackReason?: string,
  ) {
    const commandId = CommandId.make(`project-lead:${mode}:${lead.projectId}:${lead.revision}`);
    const mapError = leadError(lead.projectId, "update-lead");
    const now = yield* DateTime.now;
    const id = yield* idAllocator.allocate
      .event({ threadId: thread.id, commandId })
      .pipe(Effect.mapError(mapError));
    const events: OrchestrationV2DomainEvent[] = [
      {
        id,
        type: mode === "create" ? "thread.created" : "thread.metadata-updated",
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...thread,
          title: "Lead",
          titleRenamed: true,
          titleRegeneration: null,
          updatedAt: now,
        },
      },
    ];
    if (fallbackReason !== undefined) {
      const noticeId = yield* idAllocator.allocate
        .event({ threadId: thread.id, commandId })
        .pipe(Effect.mapError(mapError));
      events.push({ ...makeProjectLeadFallbackEvent(thread, fallbackReason), id: noticeId });
    }
    const result = yield* eventSink
      .commitCommand({
        commandId,
        threadId: thread.id,
        commandType: mode === "create" ? "thread.create" : "thread.metadata.update",
        acceptedAt: now,
        bindProjectLead: { projectId: lead.projectId, revision: lead.revision },
        events,
        effects: [],
      })
      .pipe(Effect.mapError(mapError));
    if (!result.committed) {
      return yield* new ProjectInvalidError({
        projectId: lead.projectId,
        detail: "This project Lead decision was superseded. Reload its current state.",
      });
    }
  });

  const ensureLead: ProjectService["Service"]["ensureLead"] = Effect.fn(
    "ProjectService.ensureLead",
  )((input) =>
    threadCommands.withProjectLock(
      input.projectId,
      Effect.gen(function* () {
        const lead = yield* getLead(input.projectId);
        if (
          (lead.state !== "eligible" && lead.state !== "replacement_pending") ||
          lead.availability === "archived"
        )
          return lead;
        const current = yield* readRow(input.projectId);
        if (Option.isNone(current))
          return yield* new ProjectNotFoundError({ projectId: input.projectId });
        const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
        if (maxRuntimeMode !== undefined && isRuntimeModeAbove("approval-required", maxRuntimeMode))
          return lead;
        const model = yield* input.resolveModel(current.value);
        if (model === null) return lead;
        const id = yield* idAllocator.allocate
          .thread({ projectId: input.projectId })
          .pipe(Effect.mapError(leadError(input.projectId, "update-lead")));
        const now = yield* DateTime.now;
        yield* commitLeadThread(
          lead,
          makeProjectLeadThread(input.projectId, id, model.selection, now),
          "create",
          model.fallbackReason,
        );
        return yield* getLead(input.projectId);
      }),
    ),
  );

  const decideLead: ProjectService["Service"]["decideLead"] = Effect.fn(
    "ProjectService.decideLead",
  )(({ projectId, revision, decision }) =>
    threadCommands.withProjectLock(
      projectId,
      Effect.gen(function* () {
        const lead = yield* getLead(projectId);
        const invalid = (detail: string) => new ProjectInvalidError({ projectId, detail });
        if (
          (yield* readProjectMemberAssociation(sql, projectId).pipe(
            Effect.mapError(leadError(projectId, "read-lead")),
          )) !== null
        ) {
          return yield* invalid("The project Lead is managed by its home environment.");
        }
        const next =
          decision.type === "no_existing_lead"
            ? "eligible"
            : decision.type === "suppress"
              ? "suppressed"
              : "conflict";
        if (
          decision.type === "adopt" &&
          lead.threadId === decision.threadId &&
          lead.availability !== "reconcile"
        )
          return lead;
        if (decision.type !== "adopt" && lead.state === next && lead.revision === revision + 1)
          return lead;
        if (lead.revision !== revision)
          return yield* invalid("The project Lead changed. Reload its current state.");
        if (
          lead.state === "bound" &&
          lead.availability !== "reconcile" &&
          decision.type !== "suppress"
        ) {
          return yield* invalid("The project already has a Lead.");
        }
        const mapError = leadError(projectId, "update-lead");
        if (decision.type === "adopt") {
          yield* threadCommands.withLock(
            decision.threadId,
            Effect.gen(function* () {
              const candidate = yield* threadProjections
                .findThread(decision.threadId)
                .pipe(Effect.mapError(mapError));
              if (
                candidate === null ||
                candidate.deletedAt !== null ||
                candidate.projectId !== projectId ||
                candidate.linkOrigin !== undefined ||
                candidate.lineage.parentThreadId !== null ||
                candidate.lineage.workflowStep === true
              )
                return yield* invalid("A Lead must be a top-level thread in this project.");
              yield* commitLeadThread(lead, candidate, "adopt");
            }),
          );
        } else {
          const changed = yield* eventSink
            .commitProjectLeadChange({
              projectId,
              change: Effect.gen(function* () {
                const live = yield* readProjectLead(sql, projectId);
                if (live?.revision !== revision) return false;
                if (
                  decision.type === "no_existing_lead" &&
                  decision.candidateVersion !== (yield* leadCandidateVersion(projectId))
                ) {
                  return yield* invalid(
                    "The Lead candidate list changed. Open Lead to review it again.",
                  );
                }
                yield* backupProjectLeadDecision(sql, live);
                return yield* transitionProjectLead(sql, {
                  projectId,
                  expected: revision,
                  next: { state: next, threadId: null },
                });
              }),
            })
            .pipe(
              Effect.catchTags({
                SqlError: (cause) => Effect.fail(mapError(cause)),
                EventSinkWriteError: (cause) => Effect.fail(mapError(cause)),
                EventSinkStreamError: (cause) => Effect.fail(mapError(cause)),
              }),
            );
          if (!changed)
            return yield* invalid("The project Lead changed. Reload its current state.");
        }
        return yield* getLead(projectId);
      }),
    ),
  );

  const listLeadWorkers: ProjectService["Service"]["listLeadWorkers"] = Effect.fn(
    "ProjectService.listLeadWorkers",
  )(({ projectId, leadThreadId, threadId, after, limit }) =>
    sql<{
      readonly threadId: ThreadId;
      readonly position: number;
      readonly workspace: "shared" | "unprepared" | "worktree";
    }>`
      SELECT worker.thread_id AS "threadId", worker.position, COALESCE((
          SELECT CASE WHEN run.status IN ('failed', 'cancelled', 'interrupted')
              AND json_extract(run.payload_json, '$.startedAt') IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs later
                WHERE later.thread_id = run.thread_id AND later.ordinal > 1
              )
            THEN 'unprepared' ELSE 'worktree' END
          FROM orchestration_v2_projection_runs run
          WHERE ${threadId ?? null} IS NOT NULL AND run.thread_id = worker.thread_id AND run.ordinal = 1
            AND json_extract(run.payload_json, '$.workspacePreparation.type') = 'worktree'
        ), 'shared') AS workspace
      FROM project_lead_workers worker
      JOIN project_leads lead USING (project_id)
      JOIN projection_projects project USING (project_id)
      JOIN orchestration_v2_projection_threads thread ON thread.thread_id = worker.thread_id
      WHERE worker.project_id = ${projectId} AND lead.lead_thread_id = ${leadThreadId}
        AND project.deleted_at IS NULL AND thread.deleted_at IS NULL
        AND thread.project_id = worker.project_id AND worker.position > ${after}
        AND (${threadId ?? null} IS NULL OR worker.thread_id = ${threadId ?? null})
      ORDER BY worker.position
      LIMIT ${limit}
    `.pipe(Effect.mapError(leadError(projectId, "read-lead"))),
  );

  const enrichShell = (shell: OrchestrationProjectShell) =>
    projectEnrichment.getAvailable(shell.workspaceRoot).pipe(
      Effect.map((enrichment) => ({
        ...shell,
        repositoryIdentity: enrichment.repositoryIdentity,
      })),
    );

  const getShell: ProjectService["Service"]["getShell"] = Effect.fn("ProjectService.getShell")(
    function* (projectId) {
      const shell = yield* projects
        .getShell(projectId)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
          ),
        );
      return Option.isNone(shell) ? shell : Option.some(yield* enrichShell(shell.value));
    },
  );

  const listShells: ProjectService["Service"]["listShells"] = Effect.fn(
    "ProjectService.listShells",
  )(function* (options) {
    const shells = yield* projects
      .listShells(options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-projects", cause }),
        ),
      );
    return yield* Effect.forEach(shells, enrichShell, { concurrency: 16 });
  });

  const listRows = projects
    .list()
    .pipe(
      Effect.mapError((cause) => new ProjectOperationError({ operation: "list-projects", cause })),
    );

  const snapshot = Effect.gen(function* () {
    const rows = yield* listRows;
    const hydrated = yield* Effect.forEach(rows, hydrate, { concurrency: 8 });
    return {
      projects: hydrated,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    } satisfies ProjectSnapshot;
  });

  const listPage: ProjectService["Service"]["listPage"] = Effect.fn("ProjectService.listPage")(
    function* ({ cursor, limit }) {
      const rows = (yield* listRows).filter((project) => project.deletedAt === null);
      const projects = yield* Effect.forEach(
        rows.slice(cursor, cursor + limit),
        (row) =>
          hydrate(row).pipe(
            Effect.filterOrElse(
              (project) => project.repositoryIdentity !== null,
              (project) =>
                projectEnrichment
                  .readRepositoryIdentity(project.workspaceRoot)
                  .pipe(Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity }))),
            ),
          ),
        { concurrency: 8 },
      );
      return { projects, nextCursor: cursor + limit < rows.length ? cursor + limit : null };
    },
  );

  return ProjectService.of({
    create,
    bootstrap,
    update,
    delete: deleteProject,
    changeAssociation,
    getAssociation,
    getLead,
    listLeadCandidates,
    ensureLead,
    decideLead,
    listLeadWorkers,
    getById,
    getByWorkspaceRoot,
    workspaceScanDirectory,
    snapshot,
    listPage,
    getShell,
    listShells,
  });
});

export const layer = Layer.effect(ProjectService, make).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);

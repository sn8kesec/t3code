import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Tracer from "effect/Tracer";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  ModelSelection,
  type Project,
  ProjectId,
  type ProjectTrackedFolder,
  ProviderDriverKind,
  ProviderInstanceId,
  SourceControlProviderKind,
  SourceControlRepositoryError,
  type ServerProvider,
  type ManagedPolicySummary,
  type ProviderRuntimeModeLimit,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import {
  orchestrationCommandDuration,
  orchestrationCommandsTotal,
} from "../observability/Metrics.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import {
  makeProjectLeadThread,
  resolveProjectLeadModel,
} from "../orchestration-v2/ProjectLeads.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectLeadProvisioning from "./ProjectLeadProvisioning.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import { mutateProjectWithClone } from "./ProjectMutation.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerMetadata = Layer.merge(
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (workspaceRoot) =>
      Effect.succeed({
        canonicalKey: `github.com/t3tools/${workspaceRoot.split("/").at(-1)}`,
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: `git@github.com:t3tools/${workspaceRoot.split("/").at(-1)}.git`,
        },
        rootPath: workspaceRoot,
      }),
  }),
  Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: (workspaceRoot) => Effect.succeed(`${workspaceRoot}/favicon.svg`),
  }),
);

class EnrichmentCompletions extends Context.Service<EnrichmentCompletions, Queue.Queue<void>>()(
  "t3/project/ProjectService.test/EnrichmentCompletions",
) {}

const layerEnrichmentCompletions = Layer.effectContext(
  Effect.gen(function* () {
    const completions = yield* Queue.unbounded<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (
            span.name === "ProjectEnrichmentService.resolveRepositoryIdentity" ||
            span.name === "ProjectEnrichmentService.resolveFavicon"
          ) {
            Queue.offerUnsafe(completions, undefined);
          }
        };
        return span;
      },
    });
    return Context.make(EnrichmentCompletions, completions).pipe(
      Context.add(Tracer.Tracer, tracer),
    );
  }),
);

const layerTestFor = (
  projectMetadataLayer: Layer.Layer<
    | ProjectFaviconResolver.ProjectFaviconResolver
    | RepositoryIdentityResolver.RepositoryIdentityResolver
  >,
) =>
  RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(layerWorkspacePaths),
    Layer.provideMerge(projectMetadataLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-test-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(layerEnrichmentCompletions),
  );

const layerTest = layerTestFor(layerMetadata);

const codexSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-sol" };
const claude = ProviderInstanceId.make("claudeAgent");
const alternateClaude = ProviderInstanceId.make("claude-team");
const makeLeadProvider = (instanceId: ProviderInstanceId, driver: string): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-02T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});
const codexProvider = makeLeadProvider(codexSelection.instanceId, "codex");
const claudeProvider = makeLeadProvider(claude, "claudeAgent");
const alternateProvider = makeLeadProvider(alternateClaude, "claudeAgent");
const opusHigh = { model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] };
const decodeLeadThreadModel = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ modelSelection: ModelSelection })),
);

it.effect("resolves only the requested active project page in creation order", () =>
  Effect.gen(function* () {
    const inspected = yield* Ref.make<ReadonlySet<string>>(new Set());
    const note = (workspaceRoot: string) =>
      Ref.update(inspected, (roots) => new Set([...roots, workspaceRoot]));
    const metadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (workspaceRoot) =>
          note(workspaceRoot).pipe(
            Effect.as({
              canonicalKey: `example.test${workspaceRoot}`,
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: `https://example.test${workspaceRoot}.git`,
              },
              rootPath: workspaceRoot,
            }),
          ),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) => note(workspaceRoot).pipe(Effect.as(null)),
      }),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ProjectService.ProjectService;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const changes = yield* enrichment.subscribeChanges;
      const rows = Arr.makeBy(6, (index) => ({
        project_id: `page:${index}`,
        title: `Project ${index}`,
        workspace_root: `/work/page-${index}`,
        scripts_json: "[]",
        created_at: "2026-10-01T00:00:00.000Z",
        updated_at: "2026-10-01T00:00:00.000Z",
        deleted_at: index === 1 ? "2026-10-02T00:00:00.000Z" : null,
        auto_pull: 0,
      }));
      yield* sql`INSERT INTO projection_projects ${sql.insert(rows)}`;
      const first = yield* service.listPage({ cursor: 0, limit: 2 });
      assert.deepEqual(
        first.projects.map((project) => project.id),
        ["page:0", "page:2"],
      );
      assert.equal(first.nextCursor, 2);
      assert.deepEqual(
        first.projects.map((project) => project.repositoryIdentity?.canonicalKey),
        ["example.test/work/page-0", "example.test/work/page-2"],
      );
      // A sentinel queued after the page lets the enrichment workers finish
      // earlier requests before checking which workspaces were inspected.
      yield* enrichment.request("/work/page-sentinel");
      for (;;) {
        if ((yield* PubSub.take(changes)).workspaceRoot === "/work/page-sentinel") break;
      }
      assert.deepEqual(
        new Set(yield* Ref.get(inspected)),
        new Set(["/work/page-0", "/work/page-2", "/work/page-sentinel"]),
      );
      const second = yield* service.listPage({ cursor: first.nextCursor!, limit: 2 });
      assert.deepEqual(
        second.projects.map((project) => project.id),
        ["page:3", "page:4"],
      );
      assert.equal(second.nextCursor, 4);
      const last = yield* service.listPage({ cursor: second.nextCursor!, limit: 2 });
      assert.deepEqual(
        last.projects.map((project) => project.id),
        ["page:5"],
      );
      assert.isNull(last.nextCursor);
      assert.isFalse((yield* Ref.get(inspected)).has("/work/page-1"));
      assert.deepEqual(yield* service.listPage({ cursor: 99, limit: 2 }), {
        projects: [],
        nextCursor: null,
      });
    }).pipe(Effect.scoped, Effect.provide(layerTestFor(metadata)));
  }),
);

const layerProjectServiceDependencies = Layer.mergeAll(
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provideMerge(LegacyV1ThreadImporter.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink))),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(layerWorkspacePaths),
  Layer.provideMerge(layerMetadata),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-race-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("rejects a Lead decision when a thread is inserted before the candidate cursor", () =>
  Effect.gen(function* () {
    const service = yield* ProjectService.ProjectService;
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:lead-pagination");
    const now = yield* DateTime.now;
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.1" };
    const candidate = (id: number) => {
      const threadId = ThreadId.make(`lead-candidate:${String(id).padStart(2, "0")}`);
      return {
        id: EventId.make(threadId),
        type: "thread.created" as const,
        threadId,
        occurredAt: now,
        payload: {
          ...makeProjectLeadThread(projectId, threadId, selection, now, "approval-required"),
          title: threadId,
        },
      };
    };
    yield* service.create({
      projectId,
      commandId: CommandId.make("project:lead-pagination:create"),
      title: "Candidate project",
      workspaceRoot: "/work/lead-pagination",
    });
    yield* sql`DELETE FROM project_leads WHERE project_id = ${projectId}`;
    yield* sink.write({ events: Array.from({ length: 50 }, (_, index) => candidate(index + 1)) });
    const singlePage = yield* service.listLeadCandidates({ projectId });
    assert.lengthOf(singlePage.candidates, 50);
    assert.isNull(singlePage.nextAfter);
    yield* sink.write({ events: [candidate(51)] });
    const first = yield* service.listLeadCandidates({ projectId });
    const after = first.nextAfter;
    assert.isNotNull(after);
    const final = yield* service.listLeadCandidates({ projectId, after });
    assert.deepEqual(
      final.candidates.map(({ threadId }) => threadId),
      [candidate(51).threadId],
    );
    assert.equal(first.candidateVersion, final.candidateVersion);
    assert.isNull(final.nextAfter);
    yield* sink.write({ events: [candidate(0)] });
    const stalePage = yield* service.listLeadCandidates({ projectId, after });
    assert.equal(stalePage.revision, first.revision);
    assert.notEqual(stalePage.candidateVersion, first.candidateVersion);
    const result = yield* service
      .decideLead({
        projectId,
        revision: first.revision,
        decision: { type: "no_existing_lead", candidateVersion: first.candidateVersion },
      })
      .pipe(Effect.flip);
    assert.include(result.message, "candidate list changed");
    assert.equal((yield* service.getLead(projectId)).state, "needs_adoption");
  }).pipe(
    Effect.provide(ProjectService.layer.pipe(Layer.provideMerge(layerProjectServiceDependencies))),
  ),
);

const waitForProject = Effect.fn("ProjectServiceTest.waitForProject")(function* (
  service: ProjectService.ProjectService["Service"],
  projectId: ProjectId,
  predicate: (project: Project) => boolean,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const completions = yield* EnrichmentCompletions;
      for (;;) {
        const project = Option.getOrThrow(yield* service.getById(projectId));
        if (predicate(project)) return project;
        yield* Queue.take(completions);
      }
    }),
  );
});

it.effect.each([
  { name: "auto allowed", modes: ["approval-required", "auto"], expected: "auto" },
  { name: "managed ceiling", ceiling: "approval-required", expected: "approval-required" },
  { name: "provider without auto", modes: ["approval-required"], expected: "approval-required" },
  { name: "folder blocks auto", blocked: "auto", expected: "approval-required" },
  { name: "folder blocks approval", blocked: "approval-required", expected: null },
  { name: "no provider", noProvider: true, expected: null },
] as const)("creates an idle Lead after explicit project creation ($name)", (testCase) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:provisioned");
    const policy: ManagedPolicySummary | undefined =
      "ceiling" in testCase
        ? {
            organization: "Example Corp",
            lockedSettings: [],
            limits: { maxRuntimeMode: testCase.ceiling },
          }
        : undefined;
    const limits: ReadonlyArray<ProviderRuntimeModeLimit> =
      "blocked" in testCase ? [{ mode: testCase.blocked, reason: "project-settings" }] : [];
    const { provisionLeadAfterCreate } = yield* ProjectLeadProvisioning.make.pipe(
      Effect.provide(
        Layer.merge(
          ServerSettings.layerTest({}, policy),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(
              "noProvider" in testCase
                ? []
                : [
                    {
                      ...claudeProvider,
                      ...("modes" in testCase ? { supportedRuntimeModes: testCase.modes } : {}),
                    },
                  ],
            ),
            runtimeModeLimits: () => Effect.succeed(limits),
          }),
        ),
      ),
    );
    const create = mutateProjectWithClone(
      projects,
      { discard: () => Effect.void },
      {
        type: "project.create",
        commandId: CommandId.make("project:provisioned:create"),
        projectId,
        title: "Project",
        workspaceRoot: "/work/provisioned",
      },
      provisionLeadAfterCreate,
    );
    assert.equal((yield* create).id, projectId);
    assert.equal((yield* create).id, projectId);

    const lead = yield* projects.getLead(projectId);
    const threads = yield* sql`
        SELECT thread_id, title, runtime_mode, active_provider_thread_id
        FROM orchestration_v2_projection_threads WHERE project_id = ${projectId}
      `;
    if (testCase.expected === null) {
      assert.equal(lead.state, "eligible");
      assert.deepEqual(threads, []);
    } else {
      assert.equal(lead.availability, "available");
      assert.isNotNull(lead.threadId);
      assert.deepEqual(threads, [
        {
          thread_id: lead.threadId,
          title: "Lead",
          runtime_mode: testCase.expected,
          active_provider_thread_id: null,
        },
      ]);
    }
    assert.deepEqual(yield* sql`SELECT run_id FROM orchestration_v2_projection_runs`, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("provisions the cloned project's Lead only after a successful retry", () =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:retry-clone");
    const destinationPath = "/work/retry-clone";
    const remoteUrl = "https://example.test/repo.git";
    const shouldFailFirst = yield* Ref.make(true);
    const provisioned = yield* Deferred.make<void>();
    const { provisionLeadAfterCreate } = yield* ProjectLeadProvisioning.make.pipe(
      Effect.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([claudeProvider]),
          runtimeModeLimits: ({ scanCwd }) =>
            Effect.sync(() => {
              assert.equal(scanCwd, destinationPath);
              return [];
            }),
        }),
      ),
    );
    const layerClones = ProjectCloneTracker.layer.pipe(
      Layer.provide(
        Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
          prepareClone: ({ destinationPath }) =>
            Effect.succeed({ destinationPath, remoteUrl, cloneUrl: remoteUrl, repository: null }),
          cloneRepository: ({ destinationPath }) =>
            Ref.getAndSet(shouldFailFirst, false).pipe(
              Effect.flatMap((shouldFail) =>
                shouldFail
                  ? Effect.fail(
                      new SourceControlRepositoryError({
                        operation: "cloneRepository",
                        provider: SourceControlProviderKind.make("unknown"),
                        detail: "clone transfer failed",
                      }),
                    )
                  : Effect.succeed({
                      cwd: destinationPath,
                      remoteUrl,
                      repository: null,
                    }),
              ),
            ),
          discardClone: () => Effect.void,
        }),
      ),
    );

    yield* Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(
        {
          projectId,
          title: "Project",
          destinationPath,
          createdAt: "2026-12-02T00:00:00.000Z",
          remoteUrl,
        },
        {
          createProject: ({ projectId, title, workspaceRoot }) =>
            projects
              .create({
                commandId: CommandId.make("command:retry-clone:create"),
                projectId,
                title,
                workspaceRoot,
              })
              .pipe(Effect.asVoid, Effect.orDie),
          onCloned: ({ projectId }) =>
            provisionLeadAfterCreate(projectId).pipe(
              Effect.andThen(Deferred.succeed(provisioned, undefined)),
              Effect.asVoid,
            ),
        },
      );
      yield* tracker.stream.pipe(
        Stream.filter((clones) =>
          clones.some((clone) => clone.projectId === projectId && clone.phase === "failed"),
        ),
        Stream.runHead,
      );
      assert.equal((yield* projects.getLead(projectId)).state, "eligible");
      assert.deepEqual(yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads`, []);
      assert.isTrue(yield* tracker.retry(projectId));
      yield* Deferred.await(provisioned);
      const lead = yield* projects.getLead(projectId);
      assert.equal(lead.availability, "available");
      assert.deepEqual(
        yield* sql`SELECT thread_id, title FROM orchestration_v2_projection_threads WHERE project_id = ${projectId}`,
        [{ thread_id: lead.threadId, title: "Lead" }],
      );
    }).pipe(Effect.provide(layerClones));
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ProjectService", (it) => {
  it.effect("provisions one Lead across concurrent opens and respects a suppressed binding", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:lead");
      yield* service.create({
        commandId: CommandId.make("project:lead:create"),
        projectId,
        title: "Project",
        workspaceRoot: "/work/lead",
      });
      const ensure = service.ensureLead({
        projectId,
        resolveModel: (project) =>
          resolveProjectLeadModel(
            { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: codexSelection },
            project,
            [codexProvider, claudeProvider, alternateProvider],
            () => Effect.succeed([]),
          ),
      });
      const leads = yield* Effect.all([ensure, ensure, ensure], { concurrency: "unbounded" });
      const lead = leads[0]!;
      assert.isNotNull(lead.threadId);
      assert.deepEqual(leads, [lead, lead, lead]);
      assert.equal(lead.state, "bound");
      const unchanged = yield* service.ensureLead({
        projectId,
        resolveModel: () => Effect.die("An existing Lead must keep its model."),
      });
      assert.deepEqual(unchanged, lead);
      const [row] = yield* sql<{ payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${lead.threadId}
      `;
      assert.deepEqual(decodeLeadThreadModel(row!.payload_json).modelSelection, {
        instanceId: claude,
        ...opusHigh,
      });
      assert.deepEqual(
        yield* sql`
        SELECT title, runtime_mode, interaction_mode, active_provider_thread_id
        FROM orchestration_v2_projection_threads WHERE project_id = ${projectId}
      `,
        [
          {
            title: "Lead",
            runtime_mode: "auto",
            interaction_mode: "default",
            active_provider_thread_id: null,
          },
        ],
      );
      const suppress = service.decideLead({
        projectId,
        revision: lead.revision,
        decision: { type: "suppress" },
      });
      const suppressed = yield* suppress;
      assert.equal(suppressed.state, "suppressed");
      assert.deepEqual(yield* suppress, suppressed);
      assert.deepEqual(yield* ensure, suppressed);
      assert.deepEqual(
        yield* sql`
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE project_id = ${projectId}
      `,
        [{ thread_id: lead.threadId }],
      );
      yield* service.delete({
        projectId,
        commandId: CommandId.make("project:lead:delete"),
        force: true,
      });
    }),
  );

  it.effect("uses the first available Claude instance and honors a project Lead override", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:lead-model");
      const project = { projectId, workspaceRoot: "/work/lead", defaultModelSelection: null };
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: codexSelection,
        providerInstances: {
          ...DEFAULT_SERVER_SETTINGS.providerInstances,
          [alternateClaude]: { driver: alternateProvider.driver, enabled: true },
        },
      };
      const resolve = (current: typeof settings) =>
        resolveProjectLeadModel(
          current,
          project,
          [codexProvider, { ...claudeProvider, availability: "unavailable" }, alternateProvider],
          () => Effect.succeed([]),
        );
      assert.deepEqual(yield* resolve(settings), {
        selection: { instanceId: alternateClaude, ...opusHigh },
        runtimeMode: "auto",
      });
      assert.deepEqual(
        yield* resolve({
          ...settings,
          leadModelSelection: { instanceId: alternateClaude, ...opusHigh },
          projectSettingsOverrides: { [projectId]: { leadModelSelection: codexSelection } },
        }),
        { selection: codexSelection, runtimeMode: "auto" },
      );
    }),
  );

  it.effect.each(["unavailable", "turned off"] as const)(
    "puts the Lead model fallback in the timeline when Claude is %s",
    (reason) =>
      Effect.gen(function* () {
        const service = yield* ProjectService.ProjectService;
        const sql = yield* SqlClient.SqlClient;
        const fixture = reason === "unavailable" ? "unavailable" : "disabled";
        const projectId = ProjectId.make(`project:lead-model-${fixture}`);
        yield* service.create({
          commandId: CommandId.make(`project:lead-model-${fixture}:create`),
          projectId,
          title: "Project",
          workspaceRoot: "/work/lead",
        });
        const lead = yield* service.ensureLead({
          projectId,
          resolveModel: (project) =>
            resolveProjectLeadModel(
              {
                ...DEFAULT_SERVER_SETTINGS,
                defaultModelSelection: codexSelection,
                projectSettingsOverrides:
                  reason === "turned off"
                    ? { [projectId]: { providerInstances: { [claude]: { enabled: false } } } }
                    : {},
              },
              project,
              [
                codexProvider,
                reason === "unavailable"
                  ? { ...claudeProvider, availability: "unavailable" }
                  : claudeProvider,
              ],
              () => Effect.succeed([]),
            ),
        });
        assert.isNotNull(lead.threadId);
        const [thread] = yield* sql<{ payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${lead.threadId}
        `;
        assert.deepEqual(
          decodeLeadThreadModel(thread!.payload_json).modelSelection,
          codexSelection,
        );
        const notices = yield* sql<{ payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE thread_id = ${lead.threadId}
        `;
        assert.lengthOf(notices, 1);
        assert.include(JSON.parse(notices[0]!.payload_json), {
          type: "system_notice",
          runId: null,
          message: `Claude (claude-opus-5-5) is ${reason} for this project. This Lead started with gpt-6.2-sol.`,
        });
        yield* service.delete({
          projectId,
          commandId: CommandId.make(`project:lead-model-${fixture}:delete`),
          force: true,
        });
      }),
  );

  it.effect("requires adoption for a project created by an older build after migration", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:older-build");
      yield* service.create({
        commandId: CommandId.make("project:older-build:create"),
        projectId,
        title: "Project",
        workspaceRoot: "/work/older-build",
      });
      yield* sql`DELETE FROM project_leads WHERE project_id = ${projectId}`;
      const blocked = yield* service.ensureLead({
        projectId,
        resolveModel: () => Effect.die("An unreviewed project must not choose a Lead model."),
      });
      assert.equal(blocked.state, "needs_adoption");
      assert.isNull(blocked.threadId);
      const preview = yield* service.listLeadCandidates({ projectId });
      const accepted = yield* service.decideLead({
        projectId,
        revision: blocked.revision,
        decision: { type: "no_existing_lead", candidateVersion: preview.candidateVersion },
      });
      assert.equal(accepted.state, "eligible");
      assert.equal(accepted.revision, 1);
      yield* service.delete({ projectId, commandId: CommandId.make("project:older-build:delete") });
    }),
  );

  it.effect("creates, updates, resolves, snapshots, and soft-deletes projects", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:service-test");
      const sql = yield* SqlClient.SqlClient;
      const lead = sql`SELECT state, revision FROM project_leads WHERE project_id = ${projectId}`;
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex_custom"),
        model: "gpt-5.1-codex",
      } as const;
      yield* TestClock.setTime(Date.parse("2026-06-20T10:00:00.000Z"));

      const created = yield* service.create({
        commandId: CommandId.make("command:project:create"),
        projectId,
        title: "Project",
        workspaceRoot: "/work/project/",
        defaultModelSelection: modelSelection,
        scripts: [
          {
            id: "setup",
            name: "Setup",
            command: "vp install",
            icon: "configure",
            runOnWorktreeCreate: true,
          },
        ],
      });
      assert.equal(created.workspaceRoot, "/work/project");
      assert.isNull(created.repositoryIdentity);
      assert.isNull(created.faviconPath);
      assert.deepEqual(yield* lead, [{ state: "eligible", revision: 0 }]);

      const hydratedCreated = yield* waitForProject(
        service,
        projectId,
        (project) => project.repositoryIdentity !== null && project.faviconPath !== null,
      );
      assert.equal(hydratedCreated?.repositoryIdentity?.canonicalKey, "github.com/t3tools/project");
      assert.equal(hydratedCreated?.faviconPath, "/work/project/favicon.svg");

      const updated = yield* service.update({
        commandId: CommandId.make("command:project:update"),
        projectId,
        title: "Renamed",
        autoPull: true,
        projectIcon: { kind: "emoji", emoji: "🦊" },
        faviconPath: "/work/project/custom.svg",
        defaultThreadEnvMode: "worktree",
      });
      assert.equal(updated.title, "Renamed");
      assert.equal(updated.createdAt, created.createdAt);
      assert.isTrue(updated.autoPull);
      assert.deepEqual(updated.projectIcon, { kind: "emoji", emoji: "🦊" });
      assert.equal(updated.faviconPath, "/work/project/custom.svg");
      assert.equal(updated.defaultThreadEnvMode, "worktree");

      const byId = yield* service.getById(projectId);
      const byWorkspace = yield* service.getByWorkspaceRoot("/work/project/");
      assert.isTrue(Option.isSome(byId));
      assert.isTrue(Option.isSome(byWorkspace));
      assert.equal(Option.getOrThrow(byWorkspace).id, projectId);
      assert.isTrue(Option.getOrThrow(byId).autoPull);
      assert.deepEqual(Option.getOrThrow(byId).projectIcon, updated.projectIcon);
      assert.equal(Option.getOrThrow(byId).faviconPath, updated.faviconPath);
      assert.equal(Option.getOrThrow(byId).defaultThreadEnvMode, "worktree");
      const reset = yield* service.update({
        commandId: CommandId.make("command:project:reset-appearance"),
        projectId,
        autoPull: false,
        projectIcon: null,
        faviconPath: null,
        defaultThreadEnvMode: null,
      });
      assert.isFalse(reset.autoPull);
      assert.isNull(reset.projectIcon);
      assert.equal(
        (yield* waitForProject(
          service,
          projectId,
          (project) => project.faviconPath === hydratedCreated.faviconPath,
        )).faviconPath,
        hydratedCreated.faviconPath,
      );
      assert.isNull(reset.defaultThreadEnvMode);
      assert.deepEqual(
        (yield* service.snapshot).projects.map((project) => project.id),
        [projectId],
      );

      const deleted = yield* service.delete({
        commandId: CommandId.make("command:project:delete"),
        projectId,
      });
      assert.isNotNull(deleted.deletedAt);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
      assert.isTrue(Option.isSome(yield* service.getById(projectId, { includeDeleted: true })));
      assert.deepEqual((yield* service.snapshot).projects, []);

      assert.deepEqual(yield* lead, [{ state: "suppressed", revision: 1 }]);
      const changes = yield* sql<{ readonly event_type: string }>`
        SELECT event_type
        FROM orchestration_events
        WHERE aggregate_kind = 'project' AND stream_id = ${projectId}
        ORDER BY sequence ASC
      `;
      assert.deepEqual(
        changes.map((change) => change.event_type),
        ["project.created", "project.meta-updated", "project.meta-updated", "project.deleted"],
      );
    }),
  );

  it.effect("keeps a valid tracked folder list and refuses the others", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:tracked-folders");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-tracked-" }),
      );
      yield* fileSystem.makeDirectory(`${work}/app/packages/web`, { recursive: true });
      yield* fileSystem.makeDirectory(`${work}/api`);
      yield* fileSystem.writeFileString(`${work}/notes.txt`, "not a folder\n");
      const folder = (folderPath: string) => ({ path: folderPath, name: "Folder" });
      const invalid = [
        ["relative", [folder("sibling")]],
        ["own-folder", [folder(`${work}/app/`)]],
        ["parent", [folder(work)]],
        ["duplicate", [folder(`${work}/api`), folder(`${work}/api/`)]],
        ["too-many", Array.from({ length: 129 }, (_, index) => folder(`/work/other/${index}`))],
        ["missing", [folder(`${work}/gone`)]],
        ["file", [folder(`${work}/notes.txt`)]],
      ] as const;
      const create = (key: string, trackedFolders: ReadonlyArray<ProjectTrackedFolder>) =>
        service.create({
          commandId: CommandId.make(`command:tracked:create:${key}`),
          projectId,
          title: "Tracked",
          workspaceRoot: `${work}/app`,
          trackedFolders,
        });
      const update = (key: string, change: Partial<ProjectService.ProjectUpdateInput>) =>
        service.update({
          commandId: CommandId.make(`command:tracked:update:${key}`),
          projectId,
          ...change,
        });

      for (const [key, trackedFolders] of invalid) {
        assert.equal(
          (yield* create(key, trackedFolders).pipe(Effect.flip))._tag,
          "ProjectInvalidError",
        );
      }
      const tracked = [folder(path.join(work, "api")), folder(path.join(work, "app/packages/web"))];
      const created = yield* create("valid", [folder(`${work}/api/`), tracked[1]!]);
      assert.deepEqual(created.trackedFolders, tracked);

      for (const [key, trackedFolders] of invalid) {
        assert.equal(
          (yield* update(key, { trackedFolders }).pipe(Effect.flip))._tag,
          "ProjectInvalidError",
        );
      }
      // The kept list is checked against the new folder, and stays as it was when refused.
      assert.equal(
        (yield* update("move-onto", { workspaceRoot: `${work}/api` }).pipe(Effect.flip))._tag,
        "ProjectInvalidError",
      );
      assert.deepEqual((yield* update("rename", { title: "Renamed" })).trackedFolders, tracked);
      assert.deepEqual(
        Option.getOrThrow(yield* service.getById(projectId)).trackedFolders,
        tracked,
      );
      // One folder out or in applies to the list the project has, not to one a client read.
      assert.deepEqual(
        (yield* update("untrack", { untrackFolders: [`${work}/api/`] })).trackedFolders,
        tracked.slice(1),
      );
      assert.deepEqual(
        (yield* update("track", { trackFolders: tracked })).trackedFolders,
        tracked.toReversed(),
      );
      yield* update("reorder", { trackedFolders: tracked });
      // A folder already tracked may go missing; only one being added has to be there.
      yield* fileSystem.remove(`${work}/api`, { recursive: true });
      assert.deepEqual(
        (yield* update("gone", { trackedFolders: tracked })).trackedFolders,
        tracked,
      );
      assert.deepEqual((yield* update("clear", { trackedFolders: [] })).trackedFolders, []);

      // A moved project lists the repositories of the folder it moved to, without being told.
      const moved = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-moved-" }),
      );
      yield* fileSystem.makeDirectory(`${moved}/web/.git`, { recursive: true });
      assert.deepEqual((yield* update("move", { workspaceRoot: moved })).trackedFolders, [
        { path: path.join(moved, "web"), name: "web", discovered: true },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "checks tracked folder containment and duplicates across symlinks",
    () =>
      Effect.gen(function* () {
        const service = yield* ProjectService.ProjectService;
        const projectId = ProjectId.make("project:tracked-folders-symlink");
        const fileSystem = yield* FileSystem.FileSystem;
        const work = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-tracked-symlink-" }),
        );
        yield* fileSystem.makeDirectory(`${work}/parent/child`, { recursive: true });
        yield* fileSystem.makeDirectory(`${work}/api`);
        yield* fileSystem.symlink(`${work}/parent/child`, `${work}/project-link`);
        yield* fileSystem.symlink(`${work}/api`, `${work}/api-link`);
        const folder = (folderPath: string) => ({ path: folderPath, name: "Folder" });
        const expectInvalid = (error: ProjectService.ProjectServiceError, detail: string) => {
          assert.equal(error._tag, "ProjectInvalidError");
          assert.include(error.message, detail);
        };
        const create = (key: string, trackedFolders: ReadonlyArray<ProjectTrackedFolder>) =>
          service.create({
            commandId: CommandId.make(`command:tracked-symlink:create:${key}`),
            projectId,
            title: "Symlinked",
            workspaceRoot: `${work}/project-link`,
            trackedFolders,
          });

        for (const [key, trackedFolders, detail] of [
          ["own-folder", [folder(`${work}/parent/child`)], "always part of it"],
          ["parent", [folder(`${work}/parent`)], "contains the project's own folder"],
          ["duplicate", [folder(`${work}/api`), folder(`${work}/api-link`)], "listed twice"],
        ] as const) {
          expectInvalid(yield* create(key, trackedFolders).pipe(Effect.flip), detail);
        }

        yield* create("valid", [folder(`${work}/api-link`)]);
        expectInvalid(
          yield* service
            .update({
              commandId: CommandId.make("command:tracked-symlink:update"),
              projectId,
              trackFolders: [folder(`${work}/api`)],
            })
            .pipe(Effect.flip),
          "listed twice",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("records the outcome and duration of a committed project command", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const successes = Metric.value(
        Metric.withAttributes(orchestrationCommandsTotal, {
          commandType: "project.create",
          outcome: "success",
        }),
      );
      const durations = Metric.value(
        Metric.withAttributes(orchestrationCommandDuration, { commandType: "project.create" }),
      );
      const successesBefore = (yield* successes).count;
      const durationsBefore = (yield* durations).count;

      yield* service.create({
        commandId: CommandId.make("command:metrics:create"),
        projectId: ProjectId.make("project:metrics"),
        title: "Metrics",
        workspaceRoot: "/work/metrics",
      });

      assert.strictEqual((yield* successes).count - successesBefore, 1);
      assert.strictEqual((yield* durations).count - durationsBefore, 1);
    }),
  );

  it.effect("auto-bootstraps a workspace exactly once", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      yield* TestClock.setTime(Date.parse("2026-06-20T10:00:00.000Z"));
      const input = {
        commandId: CommandId.make("command:bootstrap:first"),
        projectId: ProjectId.make("project:bootstrap"),
        title: "Bootstrap",
        workspaceRoot: "/work/bootstrap/",
      };
      const first = yield* service.bootstrap(input);
      const second = yield* service.bootstrap({
        ...input,
        commandId: CommandId.make("command:bootstrap:second"),
        projectId: ProjectId.make("project:bootstrap:unused"),
      });
      assert.isTrue(first.created);
      assert.isFalse(second.created);
      assert.equal(second.project.id, first.project.id);
      assert.isNull((yield* service.getLead(first.project.id)).threadId);
    }),
  );

  it.effect("commits the event, the row and the receipt together, once per command id", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:retry");
      const input = {
        commandId: CommandId.make("command:retry:create"),
        projectId,
        title: "Retry",
        workspaceRoot: "/work/retry",
      };
      const first = yield* service.create(input);
      const retried = yield* service.create(input);
      assert.deepEqual(retried, first);
      const updateInput = {
        commandId: CommandId.make("command:retry:update"),
        projectId,
        autoPull: true,
      };
      yield* service.update(updateInput);
      yield* service.update(updateInput);

      const committed = yield* sql<{
        readonly sequence: number;
        readonly event_type: string;
        readonly receipt_sequence: number;
        readonly status: string;
        readonly aggregate_kind: string;
      }>`
        SELECT events.sequence, events.event_type,
          receipts.result_sequence AS receipt_sequence, receipts.status, receipts.aggregate_kind
        FROM orchestration_events AS events
        JOIN orchestration_command_receipts AS receipts ON receipts.command_id = events.command_id
        WHERE events.stream_id = ${projectId}
        ORDER BY events.sequence
      `;
      assert.deepEqual(
        committed.map((row) => [row.event_type, row.status, row.aggregate_kind]),
        [
          ["project.created", "accepted", "project"],
          ["project.meta-updated", "accepted", "project"],
        ],
      );
      for (const row of committed) assert.equal(row.receipt_sequence, row.sequence);
      assert.isTrue(Option.getOrThrow(yield* service.getById(projectId)).autoPull);
    }),
  );

  it.effect("replays a rejected receipt instead of re-planning the command", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:rejected");
      yield* service.create({
        commandId: CommandId.make("command:rejected:create"),
        projectId,
        title: "Rejected",
        workspaceRoot: "/work/rejected",
      });
      const invalid = {
        commandId: CommandId.make("command:rejected:script"),
        projectId,
        scripts: [
          {
            id: "Not.Valid",
            name: "Invalid",
            command: "true",
            icon: "play" as const,
            runOnWorktreeCreate: false,
          },
        ],
      };
      const first = yield* service.update(invalid).pipe(Effect.flip);
      assert.equal(first._tag, "ProjectInvalidError");
      assert.include(first.message, "Script IDs must be 1-24 lowercase letters");
      const replayed = yield* service
        .update({ ...invalid, scripts: [{ ...invalid.scripts[0]!, id: "valid" }] })
        .pipe(Effect.flip);
      assert.deepEqual(replayed, first);
      const receipts = yield* sql<{ readonly status: string; readonly aggregate_id: string }>`
        SELECT status, aggregate_id FROM orchestration_command_receipts
        WHERE command_id = ${invalid.commandId}
      `;
      assert.deepEqual(receipts, [{ status: "rejected", aggregate_id: projectId }]);
      const events = yield* sql`
        SELECT sequence FROM orchestration_events WHERE command_id = ${invalid.commandId}
      `;
      assert.deepEqual(events, []);
      assert.deepEqual(Option.getOrThrow(yield* service.getById(projectId)).scripts, []);
    }),
  );

  it.effect("saves a project's actions where Settings reads them", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("project:actions");
      const script = {
        id: "likec4-start",
        name: "LikeC4 podgląd",
        command: "npx -y likec4@latest start",
        icon: "play" as const,
        runOnWorktreeCreate: false,
      };
      yield* service.create({
        commandId: CommandId.make("command:actions:create"),
        projectId,
        title: "Actions",
        workspaceRoot: "/work/actions",
        scripts: [script],
      });
      assert.deepEqual(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]?.defaultProjectScripts,
        [script],
      );
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { defaultProjectScripts: [script], defaultThreadEnvMode: "worktree" },
        },
      });
      yield* service.update({
        commandId: CommandId.make("command:actions:update"),
        projectId,
        scripts: [],
      });
      assert.deepEqual((yield* settings.getSettings).projectSettingsOverrides[projectId], {
        defaultProjectScripts: [],
        defaultThreadEnvMode: "worktree",
      });
      // A retried command must not put its old actions back over a later edit.
      yield* settings.updateSettings({
        projectSettingsOverrides: { [projectId]: { defaultProjectScripts: [script] } },
      });
      yield* service.update({
        commandId: CommandId.make("command:actions:update"),
        projectId,
        scripts: [],
      });
      assert.deepEqual(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]?.defaultProjectScripts,
        [script],
      );
    }),
  );

  it.effect("saves a project's default model in its Settings overrides", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("project:default-model");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-5-5",
        options: [{ id: "effort", value: "medium" }],
      };
      yield* settings.updateSettings({
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: "worktree" } },
      });
      yield* service.create({
        commandId: CommandId.make("command:default-model:create"),
        projectId,
        title: "Default model",
        workspaceRoot: "/work/default-model",
      });
      yield* service.update({
        commandId: CommandId.make("command:default-model:update"),
        projectId,
        defaultModelSelection: modelSelection,
      });
      assert.deepEqual((yield* settings.getSettings).projectSettingsOverrides[projectId], {
        defaultThreadEnvMode: "worktree",
        defaultModelSelection: modelSelection,
      });
    }),
  );

  it.effect("rejects a workspace another active project holds", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const other = ProjectId.make("project:conflict:mover");
      yield* service.create({
        commandId: CommandId.make("command:conflict:holder"),
        projectId: ProjectId.make("project:conflict:holder"),
        title: "Holder",
        workspaceRoot: "/work/conflict",
      });
      yield* service.create({
        commandId: CommandId.make("command:conflict:mover"),
        projectId: other,
        title: "Mover",
        workspaceRoot: "/work/conflict-mover",
      });
      const move = yield* service
        .update({
          commandId: CommandId.make("command:conflict:move"),
          projectId: other,
          workspaceRoot: "/work/conflict",
        })
        .pipe(Effect.flip);
      assert.equal(move._tag, "ProjectConflictError");
      assert.equal(
        Option.getOrThrow(yield* service.getById(other)).workspaceRoot,
        "/work/conflict-mover",
      );
    }),
  );

  it.effect("refuses a WSL share path on Windows and allows it elsewhere", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const onWindows = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(HostProcess.Platform, "win32"));
      const projectId = ProjectId.make("project:wsl-share");
      const refused = yield* onWindows(
        service.create({
          commandId: CommandId.make("command:wsl-share"),
          projectId,
          title: "WSL",
          workspaceRoot: "\\\\wsl$\\Ubuntu\\home\\ubuntu\\repo",
        }),
      ).pipe(Effect.flip);
      assert.equal(refused._tag, "ProjectInvalidError");
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));

      const mover = ProjectId.make("project:wsl-share:mover");
      yield* onWindows(
        service.create({
          commandId: CommandId.make("command:wsl-share:mover"),
          projectId: mover,
          title: "Mover",
          workspaceRoot: "C:\\work\\wsl-share-mover",
        }),
      );
      const move = yield* onWindows(
        service.update({
          commandId: CommandId.make("command:wsl-share:move"),
          projectId: mover,
          workspaceRoot: "\\\\wsl.localhost\\Ubuntu\\home\\ubuntu\\repo",
        }),
      ).pipe(Effect.flip);
      assert.equal(move._tag, "ProjectInvalidError");

      const linux = yield* service
        .create({
          commandId: CommandId.make("command:wsl-share:linux"),
          projectId: ProjectId.make("project:wsl-share:linux"),
          title: "Linux",
          workspaceRoot: "\\\\wsl.localhost\\Ubuntu\\home\\ubuntu\\repo",
        })
        .pipe(Effect.provideService(HostProcess.Platform, "linux"));
      assert.equal(linux.title, "Linux");
    }),
  );

  it.effect("replays a workspace conflict after the workspace frees up", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const holderId = ProjectId.make("project:freed:holder");
      yield* service.create({
        commandId: CommandId.make("command:freed:holder"),
        projectId: holderId,
        title: "Holder",
        workspaceRoot: "/work/freed",
      });
      const claim = {
        commandId: CommandId.make("command:freed:claim"),
        projectId: ProjectId.make("project:freed:claim"),
        title: "Claim",
        workspaceRoot: "/work/freed",
      };
      const first = yield* service.create(claim).pipe(Effect.flip);
      yield* service.delete({
        commandId: CommandId.make("command:freed:delete"),
        projectId: holderId,
      });
      const replayed = yield* service.create(claim).pipe(Effect.flip);
      assert.deepEqual(replayed, first);
      assert.instanceOf(replayed, ProjectService.ProjectConflictError);
      assert.isTrue(
        Option.isNone(yield* service.getById(claim.projectId, { includeDeleted: true })),
      );
    }),
  );

  it.effect("returns the deleted project when a completed delete is retried", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:delete-retry");
      yield* service.create({
        commandId: CommandId.make("command:delete-retry:create"),
        projectId,
        title: "Delete retry",
        workspaceRoot: "/work/delete-retry",
      });
      // Enrichment landing between the two deletes would change the project the retry reads.
      yield* waitForProject(
        service,
        projectId,
        (project) => project.faviconPath !== null && project.repositoryIdentity !== null,
      );
      const input = { commandId: CommandId.make("command:delete-retry:delete"), projectId };
      const deleted = yield* service.delete(input);
      assert.deepEqual(yield* service.delete(input), deleted);
      const events = yield* sql<{ readonly command_id: string }>`
        SELECT command_id FROM orchestration_events
        WHERE stream_id = ${projectId} AND event_type = 'project.deleted'
      `;
      assert.deepEqual(events, [{ command_id: input.commandId }]);
    }),
  );

  it.effect("treats a deleted project as missing for updates and new deletes", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:deleted-target");
      yield* service.create({
        commandId: CommandId.make("command:deleted-target:create"),
        projectId,
        title: "Deleted target",
        workspaceRoot: "/work/deleted-target",
      });
      yield* service.delete({
        commandId: CommandId.make("command:deleted-target:delete"),
        projectId,
      });
      const again = yield* service
        .delete({ commandId: CommandId.make("command:deleted-target:delete-again"), projectId })
        .pipe(Effect.flip);
      assert.instanceOf(again, ProjectService.ProjectNotFoundError);
      const events = yield* sql<{ readonly event_type: string }>`
        SELECT event_type FROM orchestration_events
        WHERE stream_id = ${projectId} ORDER BY sequence ASC
      `;
      assert.deepEqual(
        events.map((event) => event.event_type),
        ["project.created", "project.deleted"],
      );
    }),
  );

  it.effect("rolls back the event and receipt when the row write fails", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:atomic");
      yield* sql`
        CREATE TRIGGER fail_project_row BEFORE INSERT ON projection_projects
        WHEN NEW.project_id = 'project:atomic'
        BEGIN SELECT RAISE(ABORT, 'injected row failure'); END
      `;
      const input = {
        commandId: CommandId.make("command:atomic:create"),
        projectId,
        title: "Atomic",
        workspaceRoot: "/work/atomic",
      };
      const failure = yield* service.create(input).pipe(Effect.flip);
      assert.equal(failure._tag, "ProjectOperationError");
      const leftovers = yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_events WHERE command_id = ${input.commandId}) +
          (SELECT COUNT(*) FROM orchestration_command_receipts WHERE command_id = ${input.commandId}) +
          (SELECT COUNT(*) FROM projection_projects WHERE project_id = ${projectId}) AS count
      `;
      assert.equal(leftovers[0]?.count, 0);
      yield* sql`DROP TRIGGER fail_project_row`;
      assert.equal((yield* service.create(input)).id, projectId);
    }),
  );
});

it.effect("keeps project snapshots available when optional metadata enrichment fails", () =>
  Effect.gen(function* () {
    const layerFailingMetadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) =>
          Effect.fail(
            new ProjectFaviconResolver.ProjectFaviconResolutionError({
              operation: "stat-candidate",
              workspaceRoot,
              cause: "permission denied",
            }),
          ),
      }),
    );

    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:failed-enrichment");
      yield* service.create({
        commandId: CommandId.make("command:failed-enrichment:create"),
        projectId,
        title: "Still visible",
        workspaceRoot: "/work/failed-enrichment",
      });

      const snapshot = yield* service.snapshot;
      assert.equal(snapshot.projects.length, 1);
      assert.equal(snapshot.projects[0]?.id, projectId);
      assert.equal(snapshot.projects[0]?.title, "Still visible");
      assert.isNull(snapshot.projects[0]?.repositoryIdentity ?? null);
      assert.isNull(snapshot.projects[0]?.faviconPath ?? null);
    }).pipe(Effect.provide(layerTestFor(layerFailingMetadata)));
  }),
);

it.effect("invalidates workspace-derived metadata when a project moves", () =>
  Effect.gen(function* () {
    const metadataVersion = yield* Ref.make(1);
    const layerVersionedMetadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: (workspaceRoot) =>
          Ref.get(metadataVersion).pipe(
            Effect.map((version) => ({
              canonicalKey: `example.test/v${version}${workspaceRoot}`,
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: `https://example.test/v${version}${workspaceRoot}.git`,
              },
              rootPath: workspaceRoot,
            })),
          ),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: (workspaceRoot) =>
          Ref.get(metadataVersion).pipe(
            Effect.map((version) => `${workspaceRoot}/favicon-v${version}.svg`),
          ),
      }),
    );

    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:moved-enrichment");
      yield* service.create({
        commandId: CommandId.make("command:moved-enrichment:create"),
        projectId,
        title: "Moved",
        workspaceRoot: "/work/original",
      });
      assert.equal(
        (yield* waitForProject(
          service,
          projectId,
          (project) => project.faviconPath === "/work/original/favicon-v1.svg",
        )).faviconPath,
        "/work/original/favicon-v1.svg",
      );

      yield* Ref.set(metadataVersion, 2);
      yield* service.update({
        commandId: CommandId.make("command:moved-enrichment:away"),
        projectId,
        workspaceRoot: "/work/temporary",
      });
      yield* service.snapshot;

      yield* Ref.set(metadataVersion, 3);
      yield* service.update({
        commandId: CommandId.make("command:moved-enrichment:return"),
        projectId,
        workspaceRoot: "/work/original",
      });
      assert.equal(
        (yield* waitForProject(
          service,
          projectId,
          (project) => project.faviconPath === "/work/original/favicon-v3.svg",
        )).faviconPath,
        "/work/original/favicon-v3.svg",
      );
    }).pipe(Effect.provide(layerTestFor(layerVersionedMetadata)));
  }),
);

it.effect("resolves a restored icon immediately after reselecting its saved path", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-icon-reselect-" });
    const iconPath = `${cwd}/icon.svg`;
    const metadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      ProjectFaviconResolver.layer.pipe(
        Layer.provide(layerWorkspacePaths),
        Layer.provide(T3ProjectFileLoader.layer),
        Layer.provide(NodeServices.layer),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
      const projectId = ProjectId.make("project:icon-reselect");
      yield* service.create({
        commandId: CommandId.make("command:icon-reselect:create"),
        projectId,
        title: "Icon reselection",
        workspaceRoot: cwd,
      });
      yield* service.update({
        commandId: CommandId.make("command:icon-reselect:missing"),
        projectId,
        faviconPath: "icon.svg",
      });
      assert.isNull(yield* resolver.resolvePath(cwd, "icon.svg"));
      yield* fileSystem.writeFileString(iconPath, '<svg xmlns="http://www.w3.org/2000/svg"/>');
      assert.isNull(yield* resolver.resolvePath(cwd, "icon.svg"));
      yield* service.update({
        commandId: CommandId.make("command:icon-reselect:restored"),
        projectId,
        faviconPath: "icon.svg",
      });
      assert.equal(yield* resolver.resolvePath(cwd, "icon.svg"), iconPath);
    }).pipe(Effect.provide(layerTestFor(metadata)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses a worktree container as a new project and as a new workspace root", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const fixture = yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-container-" });
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      processRunner.run({
        command: "git",
        args: ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
      });
    const source = `${fixture}/source`;
    const container = `${fixture}/container`;
    yield* fileSystem.makeDirectory(source);
    yield* fileSystem.makeDirectory(container);
    yield* git(source, "init", "-b", "develop");
    yield* fileSystem.writeFileString(`${source}/README.md`, "readme\n");
    yield* git(source, "add", "README.md");
    yield* git(source, "commit", "-m", "init");
    yield* git(fixture, "clone", "--bare", source, `${container}/.bare`);
    yield* fileSystem.writeFileString(`${container}/.git`, "gitdir: ./.bare\n");
    yield* git(container, "worktree", "add", "develop", "develop");

    yield* Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      // As cloned the container is bare; Initialize Git or a config edit clears core.bare.
      for (const coreBare of ["true", "false"]) {
        yield* git(container, "config", "core.bare", coreBare);
        const rejected = yield* service
          .create({
            commandId: CommandId.make(`command:container:create:${coreBare}`),
            projectId: ProjectId.make(`project:container:${coreBare}`),
            title: "Container",
            workspaceRoot: container,
          })
          .pipe(Effect.flip);
        assert.equal(rejected._tag, "ProjectInvalidError", `core.bare=${coreBare}`);
        assert.include(rejected.message, "Add one of its worktrees");
        assert.isTrue(Option.isNone(yield* service.getByWorkspaceRoot(container)));
      }

      const projectId = ProjectId.make("project:container:worktree");
      const worktree = yield* service.create({
        commandId: CommandId.make("command:container:worktree"),
        projectId,
        title: "Worktree",
        workspaceRoot: `${container}/develop`,
      });
      const moved = yield* service
        .update({
          commandId: CommandId.make("command:container:move"),
          projectId,
          workspaceRoot: container,
        })
        .pipe(Effect.flip);
      assert.equal(moved._tag, "ProjectInvalidError");
      assert.equal(
        Option.getOrThrow(yield* service.getById(projectId)).workspaceRoot,
        worktree.workspaceRoot,
      );
    }).pipe(Effect.provide(layerTest));
  }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("serializes two projects claiming the same workspace root", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const firstReachedCommit = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        input.projectId === "project:race:first"
          ? Deferred.succeed(firstReachedCommit, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirst)),
              Effect.andThen(eventSink.commitProjectCommand(input)),
            )
          : eventSink.commitProjectCommand(input),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const claim = (name: string) =>
      service.create({
        commandId: CommandId.make(`command:race:${name}`),
        projectId: ProjectId.make(`project:race:${name}`),
        title: name,
        workspaceRoot: "/work/race",
      });
    const first = yield* claim("first").pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(firstReachedCommit);
    const second = yield* claim("second").pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.yieldNow;
    assert.isUndefined(second.pollUnsafe());
    yield* Deferred.succeed(releaseFirst, undefined);
    assert.equal((yield* Fiber.join(first)).id, "project:race:first");
    assert.equal((yield* Fiber.join(second))._tag, "ProjectConflictError");
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("keeps a folder added while a scan of the project folder waited to commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-folder-sync-" }),
    );
    const eventSink = yield* EventSink.EventSinkV2;
    const updateReachedCommit = yield* Deferred.make<void>();
    const releaseUpdate = yield* Deferred.make<void>();
    const synced = yield* Deferred.make<void>();
    const trackCommandId = CommandId.make("command:folder-sync:track");
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        input.commandId === trackCommandId
          ? Deferred.succeed(updateReachedCommit, undefined).pipe(
              Effect.andThen(Deferred.await(releaseUpdate)),
              Effect.andThen(eventSink.commitProjectCommand(input)),
            )
          : input.commandId.startsWith("project-folders:")
            ? eventSink
                .commitProjectCommand(input)
                .pipe(Effect.ensuring(Deferred.succeed(synced, undefined)))
            : eventSink.commitProjectCommand(input),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const projectId = ProjectId.make("project:folder-sync");
    yield* service.create({
      commandId: CommandId.make("command:folder-sync:create"),
      projectId,
      title: "Folder sync",
      workspaceRoot: root,
    });
    const added = {
      path: yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-elsewhere-" }),
      ),
      name: "Elsewhere",
    };
    const update = yield* service
      .update({ commandId: trackCommandId, projectId, trackedFolders: [added] })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(updateReachedCommit);
    // The scan starts from a row that does not hold the added folder yet.
    yield* fileSystem.makeDirectory(`${root}/api/.git`, { recursive: true });
    yield* TestClock.adjust("31 seconds");
    yield* service.getById(projectId);
    yield* Deferred.succeed(releaseUpdate, undefined);
    yield* Fiber.join(update);
    yield* Deferred.await(synced);
    assert.deepEqual(Option.getOrThrow(yield* service.getById(projectId)).trackedFolders, [
      { path: path.join(root, "api"), name: "api", discovered: true },
      added,
    ]);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("rejects an update that waited on the lock while its project was deleted", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const deleteReachedCommit = yield* Deferred.make<void>();
    const releaseDelete = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        input.commandType === "project.delete"
          ? Deferred.succeed(deleteReachedCommit, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDelete)),
              Effect.andThen(eventSink.commitProjectCommand(input)),
            )
          : eventSink.commitProjectCommand(input),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:update-race");
    yield* service.create({
      commandId: CommandId.make("command:update-race:create"),
      projectId,
      title: "Update race",
      workspaceRoot: "/work/update-race",
    });
    const deletion = yield* service
      .delete({ commandId: CommandId.make("command:update-race:delete"), projectId })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(deleteReachedCommit);
    const updateCommandId = CommandId.make("command:update-race:update");
    const update = yield* service
      .update({ commandId: updateCommandId, projectId, title: "Too late" })
      .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(releaseDelete, undefined);
    assert.isNotNull((yield* Fiber.join(deletion)).deletedAt);
    assert.instanceOf(yield* Fiber.join(update), ProjectService.ProjectNotFoundError);
    const receipts = yield* sql<{ readonly status: string }>`
      SELECT status FROM orchestration_command_receipts WHERE command_id = ${updateCommandId}
    `;
    assert.deepEqual(receipts, [{ status: "rejected" }]);
    const events = yield* sql<{ readonly event_type: string }>`
      SELECT event_type FROM orchestration_events
      WHERE stream_id = ${projectId} ORDER BY sequence ASC
    `;
    assert.deepEqual(
      events.map((event) => event.event_type),
      ["project.created", "project.deleted"],
    );
    assert.equal(
      Option.getOrThrow(yield* service.getById(projectId, { includeDeleted: true })).title,
      "Update race",
    );
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

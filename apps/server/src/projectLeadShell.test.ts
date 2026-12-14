import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentId,
  EventId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ShellStreamItem,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";

import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as ServerConfig from "./config.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import { makeProjectLeadThread } from "./orchestration-v2/ProjectLeads.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import { subscribeOrchestrationV2Shell } from "./ws.ts";

const layer = ProjectService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      RuntimeLayer.layerEventSink,
      ProjectStore.layer,
      ProjectionStore.layer,
      IdAllocator.layer,
      ThreadCommandExecutor.layer,
      OrchestrationEventStore.layer,
    ),
  ),
  Layer.provideMerge(LegacyV1ThreadImporter.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink))),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(
    Layer.succeed(WorkspacePaths.WorkspacePaths, {
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
        Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
    }),
  ),
  Layer.provideMerge(
    Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-lead-shell-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };

// Only project rows matter here; threads read as empty.
const withThreadShells = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(ThreadManagement.ThreadManagementService, {
      listActiveSubagentThreadIds: () => Effect.succeed([]),
      listActiveShellIndex: () => Effect.succeed([]),
      readShellSnapshot: () =>
        Effect.succeed(
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: [],
            archivedThreads: [],
          }),
        ),
      getShellSnapshot: () =>
        Effect.succeed({
          schemaVersion: 1,
          snapshotSequence: Number.MAX_SAFE_INTEGER,
          threads: [],
          archivedThreads: [],
        }),
      getThreadShell: () => Effect.succeed(null),
    } as unknown as ThreadManagement.ThreadManagementService["Service"]),
  );

/** Items up to the completion marker: the WebSocket snapshot, or the cursor replay. */
const synchronize = (afterSequence?: number) =>
  subscribeOrchestrationV2Shell({
    ...(afterSequence === undefined ? {} : { afterSequence }),
    requestCompletionMarker: true,
  }).pipe(
    Effect.flatMap((stream) =>
      stream.pipe(
        Stream.takeUntil((item) => item.kind === "synchronized"),
        Stream.runCollect,
      ),
    ),
    Effect.map((items) => Array.from(items)),
    withThreadShells,
  );

const leadUpdates = (items: ReadonlyArray<OrchestrationV2ShellStreamItem>, projectId: ProjectId) =>
  items.flatMap((item) =>
    item.kind === "project.updated" && item.project.id === projectId
      ? [item.project.lead?.threadId ?? item.project.lead]
      : [],
  );

const snapshotLead = (
  items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
  projectId: ProjectId,
) => {
  const [first] = items;
  assert.equal(first?.kind, "snapshot");
  const project =
    first?.kind === "snapshot"
      ? first.snapshot.projects.find((candidate) => candidate.id === projectId)
      : undefined;
  return project?.lead;
};

const cursor = Effect.flatMap(
  OrchestrationEventStore.OrchestrationEventStore,
  (store) => store.latestApplicationSequence,
);

const createProject = (id: string) =>
  Effect.gen(function* () {
    const service = yield* ProjectService.ProjectService;
    const projectId = ProjectId.make(id);
    yield* service.create({
      projectId,
      commandId: CommandId.make(`${id}:create`),
      title: id,
      workspaceRoot: `/work/${id}`,
    });
    return projectId;
  });

const bindLead = (projectId: ProjectId) =>
  Effect.flatMap(ProjectService.ProjectService, (service) =>
    service.ensureLead({ projectId, resolveModel: () => Effect.succeed({ selection }) }),
  );

let commits = 0;
const commit = (
  commandType: string,
  thread: OrchestrationV2AppThread,
  events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>,
  extra: Partial<Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0]> = {},
) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const commandId = CommandId.make(`${commandType}:${thread.id}:${events.length}:${++commits}`);
    return yield* sink.commitCommand({
      commandId,
      commandType,
      threadId: thread.id,
      acceptedAt: yield* DateTime.now,
      events: events.map(
        (event, index) => ({ ...event, id: EventId.make(`${commandId}:${index}`) }) as never,
      ),
      effects: [],
      ...extra,
    });
  });

const threadOf = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) => store.getThread(threadId));

const plainThread = (projectId: ProjectId, id: string) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(id);
    const thread = { ...makeProjectLeadThread(projectId, threadId, selection, now), title: id };
    yield* commit("thread.create", thread, [
      { type: "thread.created", threadId, occurredAt: now, payload: thread },
    ]);
    return thread;
  });

it.layer(layer)("project Lead on the shell stream", (it) => {
  it.effect("publishes bind, reassignment, suppression and deletion through cursor replay", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = yield* createProject("lead-flow");
      const beforeBind = yield* cursor;

      const first = yield* bindLead(projectId);
      const leadA = first.threadId!;
      const bound = yield* synchronize(beforeBind);
      assert.deepEqual(leadUpdates(bound, projectId).at(-1), leadA);
      const [boundShell] = bound.flatMap((item) =>
        item.kind === "project.updated" && item.project.id === projectId ? [item.project] : [],
      );
      assert.deepEqual(boundShell?.lead, { threadId: leadA, revision: first.revision });

      // A -> B through the delete-with-replacement path.
      const beforeReplace = yield* cursor;
      const threadA = yield* threadOf(leadA);
      const now = yield* DateTime.now;
      const replacementId = ThreadId.make("lead-flow:replacement");
      yield* commit(
        "thread.delete",
        threadA,
        [
          {
            type: "thread.deleted",
            threadId: leadA,
            occurredAt: now,
            payload: { ...threadA, deletedAt: now },
          },
          {
            type: "thread.created",
            threadId: replacementId,
            occurredAt: now,
            payload: makeProjectLeadThread(projectId, replacementId, selection, now),
          },
        ],
        { replaceProjectLead: { projectId, revision: first.revision, replacementId } },
      );
      const replaced = yield* synchronize(beforeReplace);
      assert.deepEqual(leadUpdates(replaced, projectId), [replacementId]);
      assert.equal(snapshotLead(yield* synchronize(), projectId)?.threadId, replacementId);

      // Deleting B with no replacement clears the binding.
      const beforeDelete = yield* cursor;
      const threadB = yield* threadOf(replacementId);
      yield* commit("thread.delete", threadB, [
        {
          type: "thread.deleted",
          threadId: replacementId,
          occurredAt: now,
          payload: { ...threadB, deletedAt: now },
        },
      ]);
      assert.deepEqual(leadUpdates(yield* synchronize(beforeDelete), projectId), [null]);
      assert.isNull(snapshotLead(yield* synchronize(), projectId));

      // A new Lead, then suppression, which commits in its own transaction.
      const rebound = yield* bindLead(projectId);
      assert.equal(rebound.state, "bound");
      const beforeSuppress = yield* cursor;
      yield* service.decideLead({
        projectId,
        revision: rebound.revision,
        decision: { type: "suppress" },
      });
      assert.deepEqual(leadUpdates(yield* synchronize(beforeSuppress), projectId), [null]);
      assert.isNull(snapshotLead(yield* synchronize(), projectId));
    }),
  );

  it.effect("keeps the Lead through a manual settle and through renames to Lead or Chief", () =>
    Effect.gen(function* () {
      const projectId = yield* createProject("lead-stable");
      const lead = yield* bindLead(projectId);
      const other = yield* plainThread(projectId, "lead-stable:other");
      const before = yield* cursor;
      const now = yield* DateTime.now;
      const leadThread = yield* threadOf(lead.threadId!);
      yield* commit("thread.settle", leadThread, [
        {
          type: "thread.settled",
          threadId: leadThread.id,
          occurredAt: now,
          payload: { ...leadThread, settledOverride: "settled", settledAt: now },
        },
      ]);
      for (const title of ["Lead", "Chief"]) {
        const current = yield* threadOf(other.id);
        yield* commit("thread.metadata.update", current, [
          {
            type: "thread.metadata-updated",
            threadId: other.id,
            occurredAt: now,
            payload: { ...current, title, titleRenamed: true, updatedAt: now },
          },
        ]);
      }
      assert.deepEqual(leadUpdates(yield* synchronize(before), projectId), []);
      assert.deepEqual(snapshotLead(yield* synchronize(), projectId), {
        threadId: lead.threadId!,
        revision: lead.revision,
      });
    }),
  );

  it.effect("clears the Lead of the project a bound thread moves out of", () =>
    Effect.gen(function* () {
      const source = yield* createProject("lead-move-source");
      const destination = yield* createProject("lead-move-destination");
      const moving = yield* bindLead(source);
      const staying = yield* bindLead(destination);
      const before = yield* cursor;
      const now = yield* DateTime.now;
      const thread = yield* threadOf(moving.threadId!);
      yield* commit("thread.metadata.update", thread, [
        {
          type: "thread.metadata-updated",
          threadId: thread.id,
          occurredAt: now,
          payload: { ...thread, projectId: destination, updatedAt: now },
        },
      ]);
      assert.deepEqual(leadUpdates(yield* synchronize(before), source), [null]);
      const snapshot = yield* synchronize();
      assert.isNull(snapshotLead(snapshot, source));
      // The destination keeps its own Lead; the moved thread does not become it.
      assert.equal(snapshotLead(snapshot, destination)?.threadId, staying.threadId);
    }),
  );

  it.effect("subscribes only a client that may read orchestration", () =>
    Effect.gen(function* () {
      const projectId = yield* createProject("lead-scope");
      const lead = yield* bindLead(projectId);
      const method = ORCHESTRATION_V2_WS_METHODS.subscribeShell;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof method> =>
            tag !== method,
        ),
      );
      const firstItem = (scopes: ReadonlyArray<typeof AuthOrchestrationReadScope>) =>
        Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(group);
          return yield* client[method]({}).pipe(Stream.take(1), Stream.runCollect);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(method, (input) =>
                Stream.unwrap(subscribeOrchestrationV2Shell(input).pipe(withThreadShells)),
              ),
              RpcAuthorization.layer(scopes),
            ),
          ),
        );
      const allowed = yield* firstItem([AuthOrchestrationReadScope]);
      assert.equal(snapshotLead(Array.from(allowed), projectId)?.threadId, lead.threadId);
      const denied = yield* firstItem([]).pipe(Effect.flip);
      assert.deepInclude(denied, {
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationReadScope,
      });
    }),
  );

  it.effect("rolls a Lead change back when its project event cannot be written", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ProjectService.ProjectService;
      const projectId = yield* createProject("lead-rollback");
      const refuseLeadEvents = sql`
        CREATE TRIGGER refuse_lead_events BEFORE INSERT ON orchestration_events
        WHEN NEW.event_id LIKE 'project-lead:%'
        BEGIN SELECT RAISE(ABORT, 'lead event refused'); END
      `;
      const allowLeadEvents = sql`DROP TRIGGER IF EXISTS refuse_lead_events`.pipe(Effect.orDie);
      const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        // Only the change may fail: a trigger that could not be created must fail the test.
        refuseLeadEvents.pipe(
          Effect.andThen(Effect.exit(effect)),
          Effect.ensuring(allowLeadEvents),
        );

      const unbound = yield* service.getLead(projectId);
      assert.isTrue(Exit.isFailure(yield* refused(bindLead(projectId))));
      assert.deepEqual(yield* service.getLead(projectId), unbound);
      assert.deepEqual(
        yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads WHERE project_id = ${projectId}`,
        [],
      );

      const bound = yield* bindLead(projectId);
      const suppress = service.decideLead({
        projectId,
        revision: bound.revision,
        decision: { type: "suppress" },
      });
      assert.isTrue(Exit.isFailure(yield* refused(suppress)));
      assert.deepEqual(yield* service.getLead(projectId), bound);
    }),
  );

  it.effect("clears a member's Lead on the shell through its association event", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = yield* createProject("lead-member");
      const lead = yield* bindLead(projectId);
      const before = yield* cursor;
      const member = { environmentId: EnvironmentId.make("member-host"), projectId };
      yield* service.changeAssociation(member.environmentId, {
        requestId: CommandId.make("lead-member:attach"),
        home: { environmentId: EnvironmentId.make("home-host"), projectId: ProjectId.make("home") },
        member,
        action: "attach",
        leadRevision: lead.revision,
      });
      assert.deepEqual(leadUpdates(yield* synchronize(before), projectId), [null]);
      assert.isNull(snapshotLead(yield* synchronize(), projectId));
    }),
  );

  it.effect("reports null for a project that never had a Lead", () =>
    Effect.gen(function* () {
      const projectId = yield* createProject("lead-never");
      const projects = yield* Effect.flatMap(ProjectStore.ProjectStoreV2, (store) =>
        store.listShells(),
      );
      assert.isNull(projects.find((project) => project.id === projectId)?.lead);
      assert.isNull(snapshotLead(yield* synchronize(), projectId));
      const shell = yield* Effect.flatMap(ProjectStore.ProjectStoreV2, (store) =>
        store.getShell(projectId),
      );
      assert.isNull(Option.getOrThrow(shell).lead);
    }),
  );
});

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live("delivers a Lead change to a live subscriber", () =>
  Effect.gen(function* () {
    const projectId = yield* createProject("lead-live");
    const lead = yield* bindLead(projectId);
    const stream = yield* subscribeOrchestrationV2Shell({
      afterSequence: yield* cursor,
      requestCompletionMarker: true,
    }).pipe(withThreadShells);
    const items = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
    yield* stream.pipe(
      Stream.runForEach((item) => Queue.offer(items, item)),
      Effect.forkScoped,
    );
    const next = (accept: (item: OrchestrationV2ShellStreamItem) => boolean) =>
      Queue.take(items).pipe(Effect.repeat({ until: accept }), Effect.timeout("10 seconds"));
    // Changed only after the subscriber has caught up, so it arrives on the live tail.
    yield* next((item) => item.kind === "synchronized");
    const service = yield* ProjectService.ProjectService;
    yield* service.decideLead({
      projectId,
      revision: lead.revision,
      decision: { type: "suppress" },
    });
    const update = yield* next(
      (item) => item.kind === "project.updated" && item.project.id === projectId,
    );
    assert.deepEqual(leadUpdates([update], projectId), [null]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { makeProjectLeadThread, readProjectLead } from "./ProjectLeads.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
);

it.effect.each([false, true])(
  "deletes a Lead after replacement planning (archived: %s)",
  (archived) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("lead-deletion");
      const threadId = ThreadId.make("lead-deletion:before");
      const replacementId = ThreadId.make("lead-deletion:after");
      const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const original = makeProjectLeadThread(projectId, threadId, selection, now);
      yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, 'Work', '/tmp/lead-deletion', '[]', '2026-10-01', '2026-10-01')
    `;
      yield* sql`INSERT INTO project_leads (project_id, state) VALUES (${projectId}, 'eligible')`;
      yield* sink.commitCommand({
        commandId: CommandId.make("lead-deletion:create"),
        commandType: "thread.create",
        threadId,
        acceptedAt: now,
        bindProjectLead: { projectId, revision: 0 },
        events: [
          {
            id: EventId.make("lead-deletion:created"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: original,
          },
        ],
        effects: [],
      });
      if (archived)
        yield* sql`UPDATE projection_projects SET archived_at = '2026-10-02' WHERE project_id = ${projectId}`;
      const committed = yield* sink.commitCommand({
        commandId: CommandId.make("lead-deletion:delete"),
        commandType: "thread.delete",
        threadId,
        acceptedAt: now,
        replaceProjectLead: { projectId, replacementId, revision: 1 },
        events: [
          {
            id: EventId.make("lead-deletion:deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: { ...original, deletedAt: now },
          },
          {
            id: EventId.make("lead-deletion:replaced"),
            type: "thread.created",
            threadId: replacementId,
            occurredAt: now,
            payload: makeProjectLeadThread(projectId, replacementId, selection, now),
          },
        ],
        effects: [],
      });
      const lead = yield* readProjectLead(sql, projectId);
      assert.equal(lead?.threadId, archived ? null : replacementId);
      assert.equal(lead?.state, archived ? "replacement_pending" : "bound");
      assert.deepEqual(
        committed.storedEvents.map(({ event }) => event.type),
        archived ? ["thread.deleted"] : ["thread.deleted", "thread.created"],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("commits worker launch and settlement only under the current Lead's authority", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const projectId = ProjectId.make("worker-project");
    const leadThreadId = ThreadId.make("worker-project:lead");
    const workerId = ThreadId.make("worker-project:worker");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const selection = { instanceId: providerInstanceId, model: "gpt-5" };
    const runId = RunId.make("worker-project:lead-run");
    yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, 'Work', '/tmp/worker-project', '[]', '2026-10-01', '2026-10-01')
    `;
    yield* sql`INSERT INTO project_leads (project_id, state) VALUES (${projectId}, 'eligible')`;
    const lead = makeProjectLeadThread(projectId, leadThreadId, selection, now);
    yield* sink.commitCommand({
      commandId: CommandId.make("create-worker-lead"),
      commandType: "thread.create",
      threadId: leadThreadId,
      acceptedAt: now,
      bindProjectLead: { projectId, revision: 0 },
      events: [
        {
          id: EventId.make("worker-lead-created"),
          type: "thread.created",
          threadId: leadThreadId,
          occurredAt: now,
          payload: lead,
        },
      ],
      effects: [],
    });
    const run = {
      id: runId,
      threadId: leadThreadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection: selection,
      providerThreadId: null,
      userMessageId: MessageId.make("worker-project:message"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "running" as const,
      queuePosition: null,
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("worker-lead-run"),
          type: "run.created",
          threadId: leadThreadId,
          runId,
          occurredAt: now,
          payload: run,
        },
      ],
    });
    const worker = {
      ...makeProjectLeadThread(projectId, workerId, selection, now),
      title: "Update tests",
    };
    const authority = { projectId, leadThreadId, revision: 1, providerInstanceId, runId };
    const launch = {
      commandId: CommandId.make("launch-project-worker"),
      commandType: "thread.create",
      threadId: workerId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("worker-created"),
          type: "thread.created" as const,
          threadId: workerId,
          occurredAt: now,
          payload: worker,
        },
      ],
      projectLeadWorker: { ...authority, type: "launch" as const },
    };
    yield* sink
      .commitCommand({ ...launch, projectLeadWorker: { ...launch.projectLeadWorker, revision: 0 } })
      .pipe(Effect.flip);
    assert.deepEqual(yield* sql`SELECT * FROM project_lead_workers`, []);
    const created = yield* sink.commitCommand(launch);
    const replayed = yield* sink.commitCommand(launch);
    assert.isTrue(created.committed);
    assert.isFalse(replayed.committed);
    assert.deepEqual(
      yield* sql`SELECT thread_id, launched_by_thread_id FROM project_lead_workers`,
      [{ thread_id: workerId, launched_by_thread_id: leadThreadId }],
    );
    const complete = {
      commandId: CommandId.make("complete-project-worker"),
      commandType: "thread.settle",
      threadId: workerId,
      acceptedAt: now,
      events: [
        {
          type: "thread.settled" as const,
          id: EventId.make("worker-settled"),
          threadId: workerId,
          occurredAt: now,
          payload: { ...worker, settledOverride: "settled" as const, settledAt: now },
        },
      ],
      effects: [],
      projectLeadWorker: {
        ...authority,
        type: "complete" as const,
        checkedAt: yield* Clock.currentTimeMillis,
        targetSequence: created.receipt.resultSequence,
      },
    };
    yield* sink
      .commitCommand({
        ...complete,
        projectLeadWorker: { ...complete.projectLeadWorker, targetSequence: 0 },
      })
      .pipe(Effect.flip);
    yield* sql`UPDATE project_leads SET revision = 2 WHERE project_id = ${projectId}`;
    yield* sink.commitCommand(complete).pipe(Effect.flip);
    assert.equal((yield* readProjectLead(sql, projectId))?.revision, 2);
    const settled = yield* sink.commitCommand({
      ...complete,
      projectLeadWorker: { ...complete.projectLeadWorker, revision: 2 },
    });
    assert.isTrue(settled.committed);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const thread = yield* projections.getThread(workerId);
    assert.equal(thread.settledOverride, "settled");
    assert.equal(thread.title, "Update tests");
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects an automatic settle once its thread is the bound Lead", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const projectId = ProjectId.make("settle-project");
    const leadThreadId = ThreadId.make("settle-project:lead");
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
    yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, 'Settle', '/tmp/settle-project', '[]', '2026-10-01', '2026-10-01')
    `;
    yield* sql`INSERT INTO project_leads (project_id, state) VALUES (${projectId}, 'eligible')`;
    const lead = makeProjectLeadThread(projectId, leadThreadId, selection, now);
    yield* sink.commitCommand({
      commandId: CommandId.make("create-settle-lead"),
      commandType: "thread.create",
      threadId: leadThreadId,
      acceptedAt: now,
      bindProjectLead: { projectId, revision: 0 },
      events: [
        {
          id: EventId.make("settle-lead-created"),
          type: "thread.created",
          threadId: leadThreadId,
          occurredAt: now,
          payload: lead,
        },
      ],
      effects: [],
    });
    const settle = (commandType: string, id: string) =>
      sink.commitCommand({
        commandId: CommandId.make(id),
        commandType,
        threadId: leadThreadId,
        acceptedAt: now,
        events: [
          {
            type: "thread.settled" as const,
            id: EventId.make(`${id}:event`),
            threadId: leadThreadId,
            occurredAt: now,
            payload: { ...lead, settledOverride: "settled" as const, settledAt: now },
          },
        ],
        effects: [],
      });
    const rejected = yield* settle("thread.auto-settle", "auto-settle-lead").pipe(Effect.flip);
    assert.include(
      String(rejected.cause ?? rejected),
      "A project Lead never settles automatically.",
    );
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    assert.equal((yield* projections.getThread(leadThreadId)).settledOverride, null);
    assert.isTrue((yield* settle("thread.settle", "settle-lead")).committed);
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

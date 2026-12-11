import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Interventions from "./SupervisorInterventions.ts";
import * as Nudge from "./supervisorNudge.ts";
import * as Route from "./SupervisorRoute.ts";

const instanceId = ProviderInstanceId.make("codex");
const environmentId = EnvironmentId.make("host");
const projectId = ProjectId.make("project");
const leadThreadId = ThreadId.make("thread:lead");
const epoch = "2026-01-01T00:00:00.000Z";
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("The effect worker is off, so no provider starts"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestration = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "supervisor-nudge" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);
const layerTest = Interventions.layer({ environmentId, enabled: true }).pipe(
  Layer.provide(Nudge.layerAdmission),
  Layer.provide(Route.layer({ environmentId, enabled: true, liveEnabled: true })),
  Layer.provideMerge(layerOrchestration),
);

it.effect("commits the reminder and its reservation together, once, into an idle lead", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const interventions = yield* Interventions.SupervisorInterventions;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, 'Project', '/fixture', '[]', ${epoch}, ${epoch})
    `;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:lead"),
      threadId: leadThreadId,
      projectId,
      title: "Lead",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* sql`DELETE FROM project_leads WHERE project_id = ${projectId}`;
    yield* sql`
      INSERT INTO project_leads (project_id, lead_thread_id, state)
      VALUES (${projectId}, ${leadThreadId}, 'bound')
    `;
    yield* sql`
      INSERT INTO auth_sessions (session_id, subject, scopes, method, client_device_type, issued_at, expires_at)
      VALUES ('supervisor', 'supervisor-service', '[]', 'bearer-access-token', 'bot', ${epoch},
        '2099-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO chief_coordination_enrollments (
        project_id, enabled, route_mode, route_environment_id, route_lead_thread_id,
        supervisor_peer_session_id
      ) VALUES (${projectId}, 0, 'live', ${environmentId}, ${leadThreadId}, 'supervisor')
    `;
    const reservation = (interventionId: string) => ({
      interventionId,
      environmentId,
      projectId,
      leadThreadId,
      expiresAtMs: 60_000,
    });
    const messages = Effect.map(
      projections.getThreadProjection(leadThreadId),
      (projection) => projection.messages,
    );

    yield* interventions.stage(reservation("first"));
    const accepted = yield* interventions.accept(reservation("first"));
    expect(accepted.state).toBe("accepted");
    expect(yield* interventions.accept(reservation("first"))).toEqual(accepted);
    expect(yield* messages).toMatchObject([{ createdBy: "agent", creationSource: "server" }]);

    // The first reminder left a run in progress, so a second one waits.
    yield* interventions.stage(reservation("second"));
    expect(yield* Effect.flip(interventions.accept(reservation("second")))).toMatchObject({
      reason: "not-eligible",
    });
    expect(yield* messages).toHaveLength(1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rolls the reminder back when its guard refuses at commit", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:guarded"),
      threadId: leadThreadId,
      projectId,
      title: "Lead",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* Effect.gen(function* () {
      const admission = yield* Interventions.SupervisorNudgeAdmission;
      const outcome = yield* admission.admit({
        reservation: {
          interventionId: "refused",
          environmentId,
          projectId,
          leadThreadId,
          expiresAtMs: 60_000,
        },
        text: "Reminder",
        guard: Effect.fail("No longer eligible."),
      });
      expect(outcome).toBe("done");
    }).pipe(Effect.provide(Nudge.layerAdmission));
    expect((yield* projections.getThreadProjection(leadThreadId)).messages).toEqual([]);
    // No receipt, so the same reservation can be tried again.
    expect(
      yield* sql`
        SELECT 1 FROM orchestration_command_receipts
        WHERE command_id = 'server:supervisor-nudge:refused'
      `,
    ).toEqual([]);
  }).pipe(Effect.provide(layerOrchestration)),
);

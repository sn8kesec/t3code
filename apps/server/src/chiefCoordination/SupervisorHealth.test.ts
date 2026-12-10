import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, type ProjectReportInput, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ChiefInbox from "../chiefInbox/ChiefInbox.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Coordination from "./ChiefCoordination.ts";
import * as Health from "./SupervisorHealth.ts";
import * as Operations from "./SupervisorOperations.ts";
import * as Reports from "./SupervisorReports.ts";
import * as Route from "./SupervisorRoute.ts";
import {
  chiefId,
  environmentId,
  goLive,
  leadThreadId,
  principalSessionId as principal,
  projectId,
  seed,
} from "./supervisorFixture.ts";

const layerServices = (hostId: EnvironmentId, enabled = true) => {
  const host = { environmentId: hostId, enabled };
  return Layer.merge(Health.layer(host), Operations.layer(host)).pipe(
    Layer.provideMerge(Coordination.layer({ ...host, ownerSubject: "owner" })),
    // Lets the fixture hold a report from before coordination was turned off.
    Layer.provideMerge(Reports.layer({ ...host, enabled: true })),
    Layer.provideMerge(Route.layer({ ...host, liveEnabled: true })),
    Layer.provideMerge(ChiefInbox.layer),
  );
};
const layerTest = layerServices(environmentId).pipe(Layer.provideMerge(Sqlite.layerMemory));
const layerDisabled = layerServices(environmentId, false).pipe(
  Layer.provideMerge(Sqlite.layerMemory),
);

const report = (clientRequestId: string, flag: ProjectReportInput["flag"] = "none") => ({
  clientRequestId,
  kind: "progress" as const,
  flag,
  text: `Report ${clientRequestId}`,
});
const id = (clientRequestId: string) => `report:${projectId}:${clientRequestId}`;

const services = Effect.gen(function* () {
  return {
    sql: yield* SqlClient.SqlClient,
    health: yield* Health.SupervisorHealth,
    operations: yield* Operations.SupervisorOperations,
    reports: yield* Reports.SupervisorReports,
    routes: yield* Route.SupervisorRoute,
    coordination: yield* Coordination.ChiefCoordination,
    inbox: yield* ChiefInbox.ChiefInbox,
  };
});

const setup = Effect.gen(function* () {
  yield* seed;
  const all = yield* services;
  yield* all.routes.set({
    projectId,
    mode: "live",
    leadThreadId,
    principalSessionId: principal,
  });
  yield* all.health.tick();
  return all;
});

/** The server ticks every few seconds; a long jump between ticks would read as the host sleeping. */
const pass = Effect.fnUntraced(function* (minutes: number, sweeping = false) {
  const { health, operations } = yield* services;
  for (let step = 0; step < minutes * 2; step++) {
    yield* TestClock.adjust("30 seconds");
    if (sweeping) yield* operations.sweep(principal, 0);
    yield* health.tick();
  }
});

const alerts = Effect.gen(function* () {
  const { sql } = yield* services;
  return yield* sql<{ reportId: string }>`
    SELECT report_id AS reportId FROM chief_inbox_entries ORDER BY id
  `.pipe(Effect.map((rows) => rows.map((row) => row.reportId)));
});

const state = Effect.gen(function* () {
  const { routes } = yield* services;
  return (yield* routes.status(projectId)).reason;
});

it.effect("degrades after two missed sweeps, not before", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* pass(10);
    expect(yield* state).toBeNull();
    yield* pass(1);
    expect(yield* state).toBe("supervisor-degraded");
    expect(yield* alerts).toEqual([expect.stringMatching(/^outage-principal:supervisor:/)]);
    yield* pass(5);
    expect(yield* alerts).toHaveLength(1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("forwards flagged reports when intake fails and keeps routine ones queued", () =>
  Effect.gen(function* () {
    const { reports, operations } = yield* setup;
    yield* reports.submit(leadThreadId, report("routine"));
    yield* reports.submit(leadThreadId, report("urgent", "urgent-blocker"));
    yield* pass(2, true);
    expect(yield* alerts).toEqual([]);
    yield* pass(1, true);
    expect(yield* alerts).toEqual([expect.stringMatching(/^outage-principal:/), id("urgent")]);

    // A sweep alone does not recover it; taking a report in does.
    yield* pass(1, true);
    expect(yield* state).toBe("supervisor-degraded");
    expect((yield* operations.sweep(principal, 0)).reports).toMatchObject([
      { reportId: id("routine"), chiefAlerted: false },
      { reportId: id("urgent"), chiefAlerted: true },
    ]);
    yield* operations.accept(principal, id("urgent"));
    yield* pass(1, true);
    expect(yield* state).toBeNull();
    // Escalating what the outage already sent changes nothing.
    expect(
      yield* operations.escalate(principal, {
        reportId: id("urgent"),
        reason: "urgent-blocker",
      }),
    ).toEqual({ reportId: id("urgent"), state: "delivered" });
    expect(yield* alerts).toHaveLength(2);
    // Recovery gives the backlog a fresh grace period.
    yield* pass(9, true);
    expect(yield* state).toBeNull();
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not count time the host was asleep", () =>
  Effect.gen(function* () {
    const { reports, health } = yield* setup;
    yield* reports.submit(leadThreadId, report("urgent", "urgent-blocker"));
    yield* TestClock.adjust("8 hours");
    yield* health.tick();
    expect(yield* state).toBeNull();
    yield* pass(3, true);
    expect(yield* state).toBe("supervisor-degraded");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("alerts once for a broken route and again when it breaks a second time", () =>
  Effect.gen(function* () {
    const { sql, reports } = yield* setup;
    yield* reports.submit(leadThreadId, report("urgent", "urgent-blocker"));
    const revoke = (at: string | null) => sql`UPDATE auth_sessions SET revoked_at = ${at}`;
    yield* revoke("2026-01-01T00:00:00.000Z");
    yield* pass(1);
    expect(yield* alerts).toEqual([
      expect.stringMatching(/^outage-route:project:principal-unavailable:/),
      id("urgent"),
    ]);
    yield* revoke(null);
    yield* pass(1, true);
    yield* revoke("2026-01-01T00:00:00.000Z");
    yield* pass(1);
    expect(yield* alerts).toHaveLength(3);
  }).pipe(Effect.provide(layerTest)),
);

const decision = {
  requestId: "decision",
  projectId,
  question: "Which one?",
  recommendation: null,
  consequence: "It decides the next step.",
  waitingOnAnswer: "The next step is waiting.",
  choices: ["First", "Second"],
};

it.effect("returns open work to Chief once when a live route is cleared, and keeps every row", () =>
  Effect.gen(function* () {
    const { sql, reports, operations, routes, health, coordination } = yield* setup;
    yield* sql`UPDATE chief_coordination_enrollments SET questions_enabled = 1`;
    yield* reports.submit(leadThreadId, report("urgent", "urgent-blocker"));
    yield* reports.submit(leadThreadId, report("taken"));
    yield* reports.submit(leadThreadId, report("waiting"));
    yield* operations.accept(principal, id("urgent"));
    yield* operations.accept(principal, id("taken"));
    yield* coordination.submitQuestion({ environmentId, threadId: leadThreadId }, decision);
    expect(yield* coordination.heldCards).toHaveLength(1);
    const mirrored = sql`SELECT 1 FROM chief_coordination_outbox WHERE kind = 'report-supervisor'`;

    expect(yield* coordination.hasOutstandingCards).toBe(false);
    yield* routes.clear(projectId);
    expect(yield* coordination.heldCards).toEqual([]);
    expect(yield* coordination.hasOutstandingCards).toBe(true);
    yield* health.tick();
    yield* health.tick();
    yield* routes.clear(projectId);

    expect(yield* mirrored).toHaveLength(4);
    expect(yield* coordination.heldCards).toEqual([]);
    // The accepted flagged report and the untaken routine one. The question gets its card, not an entry.
    expect(yield* alerts).toEqual([id("urgent"), id("waiting")]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("releases a held card when Supervisor escalates it or stays silent", () =>
  Effect.gen(function* () {
    const { sql, operations, coordination } = yield* setup;
    yield* sql`UPDATE chief_coordination_enrollments SET questions_enabled = 1`;
    const ask = (requestId: string) =>
      coordination.submitQuestion(
        { environmentId, threadId: leadThreadId },
        { ...decision, requestId },
      );
    const remote = coordination.submitQuestion(
      { environmentId: EnvironmentId.make("elsewhere"), threadId: leadThreadId },
      decision,
    );
    expect(yield* Effect.flip(remote)).toMatchObject({ reason: "remote-origin" });
    expect(yield* coordination.heldCards).toEqual([]);
    yield* ask("escalated");
    const escalate = operations.escalate(principal, {
      reportId: "question:escalated",
      reason: "costa-decision",
    });
    expect(yield* escalate).toEqual({ reportId: "question:escalated", state: "delivered" });
    expect(yield* escalate).toEqual({ reportId: "question:escalated", state: "delivered" });
    expect(yield* coordination.heldCards).toEqual([]);

    yield* ask("ignored");
    yield* pass(3, true);
    expect(yield* coordination.heldCards).toEqual([]);
    expect(yield* alerts).toEqual([expect.stringMatching(/^outage-principal:/)]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not replay shadow copies when a project goes live", () =>
  Effect.gen(function* () {
    yield* seed;
    const { routes, reports, operations } = yield* services;
    const route = { projectId, leadThreadId, principalSessionId: principal };
    yield* routes.set({ ...route, mode: "shadow" });
    yield* reports.submit(leadThreadId, report("mirrored", "urgent-blocker"));
    yield* routes.set({ ...route, mode: "live" });
    expect((yield* operations.sweep(principal, 0)).reports).toEqual([]);
  }).pipe(Effect.provide(layerTest)),
);

// The pilot's identifiers, in a database that is deleted with the test.
const pilotEnvironment = EnvironmentId.make("2b58dd56-5c0c-4a41-9311-7cbc393eeb8e");
const pilotProject = ProjectId.make("575da432-ab45-476c-b522-0701a74bcc65");
const pilotLead = ThreadId.make(
  "thread:project:575da432-ab45-476c-b522-0701a74bcc65:12945a45-5625-45c9-aa93-3b8004253da5",
);

it.effect("replays the pilot's backlog after an outage and a restart, with no second alert", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-supervisor-pilot-" });
    const database = path.join(directory, "statev2.sqlite");
    const open = layerServices(pilotEnvironment).pipe(
      Layer.provideMerge(Sqlite.layerFromPath(database)),
    );
    const routine = `report:${pilotProject}:routine`;
    const urgent = `report:${pilotProject}:urgent`;

    yield* Effect.gen(function* () {
      const sql = yield* seed;
      const { routes, reports } = yield* services;
      yield* sql`
        INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${pilotProject}, 'Coordination', '/fixture/coordination', '[]',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (${pilotLead}, ${pilotProject}, 'Lead', 'codex', 'auto', 'default',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}')
      `;
      yield* sql`
        INSERT INTO project_leads (project_id, lead_thread_id, state)
        VALUES (${pilotProject}, ${pilotLead}, 'bound')
      `;
      yield* routes.set({
        projectId: pilotProject,
        mode: "live",
        leadThreadId: pilotLead,
        principalSessionId: principal,
      });
      yield* reports.submit(pilotLead, report("routine"));
      yield* reports.submit(pilotLead, report("urgent", "urgent-blocker"));
      yield* pass(0.5);
      yield* pass(3);
    }).pipe(Effect.provide(open));

    yield* Effect.gen(function* () {
      const { operations, health, inbox } = yield* services;
      yield* health.tick();
      const backlog = (yield* operations.sweep(principal, 0)).reports;
      expect(backlog.map((item) => [item.reportId, item.chiefAlerted])).toEqual([
        [routine, false],
        [urgent, true],
      ]);
      for (const item of backlog) yield* operations.accept(principal, item.reportId);
      yield* operations.escalate(principal, { reportId: urgent, reason: "urgent-blocker" });
      yield* pass(1, true);
      const { entries } = yield* inbox.read(chiefId, {}, (thread) => `link:${thread}`);
      expect(entries.map((entry) => entry.report?.reportId)).toEqual([
        expect.stringMatching(/^outage-principal:/),
        urgent,
      ]);
    }).pipe(Effect.provide(open));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not send an outage what Supervisor had already taken in", () =>
  Effect.gen(function* () {
    const { reports, operations } = yield* setup;
    yield* reports.submit(leadThreadId, report("taken", "urgent-blocker"));
    yield* operations.accept(principal, id("taken"));
    yield* pass(11);
    expect(yield* state).toBe("supervisor-degraded");
    expect(yield* alerts).toEqual([expect.stringMatching(/^outage-principal:/)]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("delivers a route cleared by the CLI while coordination is off", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const { health, reports, operations, routes } = yield* services;
    yield* routes.set({
      projectId,
      mode: "shadow",
      leadThreadId,
      principalSessionId: principal,
    });
    yield* goLive(sql);
    yield* reports.submit(leadThreadId, report("waiting"));
    yield* health.setup;
    yield* TestClock.adjust("5 seconds");
    expect(yield* alerts).not.toContain(id("waiting"));

    yield* routes.clear(projectId);
    yield* TestClock.adjust("5 seconds");
    expect(yield* alerts).toContain(id("waiting"));
    expect(yield* Effect.flip(operations.sweep(principal, 0))).toMatchObject({
      reason: "disabled",
    });
  }).pipe(Effect.provide(layerDisabled)),
);

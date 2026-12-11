import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, type SupervisorReservation, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Interventions from "./SupervisorInterventions.ts";
import * as Route from "./SupervisorRoute.ts";

const environmentId = EnvironmentId.make("chief-host");
const projectId = ProjectId.make("enrolled-project");
const leadThreadId = ThreadId.make("project-lead");

const layerAdmission = Layer.effect(
  Interventions.SupervisorNudgeAdmission,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return Interventions.SupervisorNudgeAdmission.of({
      admit: ({ reservation, text, guard }) =>
        sql
          .withTransaction(
            guard.pipe(
              Effect.andThen(
                sql`INSERT INTO fixture_admissions (intervention_id, thread_id, text)
                    VALUES (${reservation.interventionId}, ${reservation.leadThreadId}, ${text})`,
              ),
            ),
          )
          .pipe(
            // A refused guard rolls back, as a refused command does.
            Effect.catchIf(
              (error) => typeof error === "string",
              () => Effect.void,
            ),
            Effect.as("done" as const),
          ),
    });
  }),
);

const openDatabase = (dbPath: string, enabled = true) =>
  Interventions.layer({ environmentId, enabled }).pipe(
    Layer.provide(layerAdmission),
    Layer.provideMerge(Route.layer({ environmentId, enabled, liveEnabled: true })),
    Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
  );

const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-supervisor-restart-" });
  const dbPath = path.join(directory, "statev2.sqlite");
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const epoch = "2026-01-01T00:00:00.000Z";
    yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, 'Project', '/fixture', '[]', ${epoch}, ${epoch})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      )
      VALUES (${leadThreadId}, ${projectId}, 'Lead', 'codex', 'auto', 'default', ${epoch}, ${epoch}, '{}')
    `;
    yield* sql`INSERT INTO project_leads (project_id, lead_thread_id, state)
      VALUES (${projectId}, ${leadThreadId}, 'bound')`;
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
    yield* sql`CREATE TABLE fixture_admissions (intervention_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, text TEXT NOT NULL)`;
  }).pipe(Effect.provide(openDatabase(dbPath)));

  const reservation = {
    interventionId: "board-intervention-1",
    projectId,
    environmentId,
    leadThreadId,
    expiresAtMs: (yield* Clock.currentTimeMillis) + 60_000,
  } satisfies SupervisorReservation;
  return { dbPath, reservation };
});

it.effect("seals an expired Board reservation that never reached T3 across database reopen", () =>
  Effect.gen(function* () {
    const { dbPath, reservation } = yield* makeFixture;
    yield* TestClock.adjust("1 minute");
    yield* Effect.gen(function* () {
      const service = yield* Interventions.SupervisorInterventions;
      expect(yield* service.cancelExpired(reservation)).toEqual({ state: "cancelled" });
    }).pipe(Effect.provide(openDatabase(dbPath, false)));

    yield* Effect.gen(function* () {
      const service = yield* Interventions.SupervisorInterventions;
      const sql = yield* SqlClient.SqlClient;
      expect(yield* service.stage(reservation)).toEqual({ state: "cancelled" });
      expect(yield* service.accept(reservation)).toEqual({ state: "cancelled" });
      expect(
        yield* Effect.flip(
          service.stage({ ...reservation, expiresAtMs: reservation.expiresAtMs + 60_000 }),
        ),
      ).toMatchObject({ reason: "conflict" });
      expect(yield* sql`SELECT 1 FROM chief_coordination_outbox`).toEqual([]);
      expect(yield* sql`SELECT 1 FROM fixture_admissions`).toEqual([]);
    }).pipe(Effect.provide(openDatabase(dbPath)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("cancels the staged outbox after restart when the reservation expires", () =>
  Effect.gen(function* () {
    const { dbPath, reservation } = yield* makeFixture;
    yield* Effect.gen(function* () {
      const service = yield* Interventions.SupervisorInterventions;
      expect(yield* service.stage(reservation)).toEqual({ state: "pending" });
    }).pipe(Effect.provide(openDatabase(dbPath)));

    yield* TestClock.adjust("1 minute");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* Interventions.SupervisorInterventions;
      yield* sql`UPDATE project_leads SET state = 'suppressed', lead_thread_id = NULL`;
      expect(yield* service.accept(reservation)).toEqual({ state: "cancelled" });
      expect(yield* service.stage(reservation)).toEqual({ state: "cancelled" });
      expect(
        yield* sql`SELECT cancelled_at_ms, delivered_at_ms FROM chief_coordination_outbox`,
      ).toEqual([{ cancelled_at_ms: reservation.expiresAtMs, delivered_at_ms: null }]);
      expect(yield* sql`SELECT 1 FROM fixture_admissions`).toEqual([]);
    }).pipe(Effect.provide(openDatabase(dbPath)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("returns the original accepted receipt when delivery is retried after restart", () =>
  Effect.gen(function* () {
    const { dbPath, reservation } = yield* makeFixture;
    const original = yield* Effect.gen(function* () {
      const service = yield* Interventions.SupervisorInterventions;
      yield* service.stage(reservation);
      const [accepted, replay] = yield* Effect.all(
        [service.accept(reservation), service.accept(reservation)],
        { concurrency: "unbounded" },
      );
      expect(accepted.state).toBe("accepted");
      expect(replay).toEqual(accepted);
      return accepted;
    }).pipe(Effect.provide(openDatabase(dbPath)));

    yield* TestClock.adjust("4 hours");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* Interventions.SupervisorInterventions;
      expect(yield* service.cancelExpired(reservation)).toEqual(original);
      expect(yield* service.stage(reservation)).toEqual(original);
      expect(yield* service.accept(reservation)).toEqual(original);
      expect(yield* sql`SELECT thread_id FROM fixture_admissions`).toEqual([
        { thread_id: leadThreadId },
      ]);
      expect(
        yield* sql`SELECT destination_key FROM chief_coordination_outbox WHERE delivered_at_ms IS NOT NULL`,
      ).toEqual([{ destination_key: leadThreadId }]);
    }).pipe(Effect.provide(openDatabase(dbPath)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps live admission disabled and rejects a different Lead", () =>
  Effect.gen(function* () {
    const { dbPath, reservation } = yield* makeFixture;
    yield* Effect.gen(function* () {
      const service = yield* Interventions.SupervisorInterventions;
      expect(yield* Effect.flip(service.stage(reservation))).toMatchObject({ reason: "disabled" });
    }).pipe(Effect.provide(openDatabase(dbPath, false)));
    yield* Effect.gen(function* () {
      const service = yield* Interventions.SupervisorInterventions;
      const sql = yield* SqlClient.SqlClient;
      const wrongLead = { ...reservation, leadThreadId: ThreadId.make("elsewhere") };
      expect(yield* Effect.flip(service.stage(wrongLead))).toMatchObject({
        reason: "destination-unavailable",
      });
      yield* service.stage(reservation);
      yield* sql`UPDATE project_leads SET state = 'suppressed', lead_thread_id = NULL`;
      expect(yield* Effect.flip(service.accept(reservation))).toMatchObject({
        reason: "destination-unavailable",
      });
      expect(yield* sql`SELECT 1 FROM fixture_admissions`).toEqual([]);
    }).pipe(Effect.provide(openDatabase(dbPath)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stages only on a live route", () =>
  Effect.gen(function* () {
    const { dbPath, reservation } = yield* makeFixture;
    yield* Effect.gen(function* () {
      const service = yield* Interventions.SupervisorInterventions;
      const sql = yield* SqlClient.SqlClient;
      for (const mode of ["shadow", null] as const) {
        yield* sql`UPDATE chief_coordination_enrollments SET route_mode = ${mode}, enabled = 1`;
        expect(yield* Effect.flip(service.stage(reservation))).toMatchObject({
          reason: "destination-unavailable",
        });
      }
      expect(yield* sql`SELECT 1 FROM chief_coordination_interventions`).toEqual([]);
    }).pipe(Effect.provide(openDatabase(dbPath)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not nudge a snoozed, working or waiting lead, and keeps the reservation", () =>
  Effect.gen(function* () {
    const { dbPath, reservation } = yield* makeFixture;
    yield* Effect.gen(function* () {
      const service = yield* Interventions.SupervisorInterventions;
      const sql = yield* SqlClient.SqlClient;
      yield* service.stage(reservation);
      const refused = Effect.map(Effect.flip(service.accept(reservation)), (error) =>
        expect(error).toMatchObject({ reason: "not-eligible" }),
      );

      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = '{"snoozedUntil":"2099-01-01T00:00:00.000Z"}'
      `;
      yield* refused;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}'`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests (
          runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
        ) VALUES ('ask', ${leadThreadId}, 'node', 'user_input', 'pending',
          '2026-01-01T00:00:00.000Z', '{}')
      `;
      yield* refused;
      expect(yield* sql`SELECT state FROM chief_coordination_interventions`).toEqual([
        { state: "pending" },
      ]);
      expect(yield* sql`SELECT 1 FROM fixture_admissions`).toEqual([]);
    }).pipe(Effect.provide(openDatabase(dbPath)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("answers a repeated stage with the reservation's current state", () =>
  Effect.gen(function* () {
    const { dbPath, reservation } = yield* makeFixture;
    yield* Effect.gen(function* () {
      const service = yield* Interventions.SupervisorInterventions;
      expect(yield* service.stage(reservation)).toEqual({ state: "pending" });
      expect(yield* service.stage(reservation)).toEqual({ state: "pending" });
      // Unknown and not yet expired: nothing to seal.
      expect(
        yield* Effect.flip(service.cancelExpired({ ...reservation, interventionId: "unknown" })),
      ).toMatchObject({ reason: "not-expired" });
    }).pipe(Effect.provide(openDatabase(dbPath)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("lets only one of clearing the route and accepting the reminder win", () =>
  Effect.gen(function* () {
    const { dbPath, reservation } = yield* makeFixture;
    yield* Effect.gen(function* () {
      const service = yield* Interventions.SupervisorInterventions;
      const routes = yield* Route.SupervisorRoute;
      const sql = yield* SqlClient.SqlClient;
      yield* service.stage(reservation);
      yield* routes.clear(projectId);
      expect(yield* service.accept(reservation)).toEqual({ state: "cancelled" });
      expect(yield* sql`SELECT 1 FROM fixture_admissions`).toEqual([]);
    }).pipe(Effect.provide(openDatabase(dbPath)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps the report a reminder is about out of the message the Lead reads", () =>
  Effect.gen(function* () {
    const { dbPath, reservation } = yield* makeFixture;
    yield* Effect.gen(function* () {
      const service = yield* Interventions.SupervisorInterventions;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO chief_coordination_outbox (
          origin_environment_id, request_id, destination_environment_id, destination_key,
          kind, payload_json, created_at_ms, available_at_ms
        ) VALUES (${environmentId}, 'lead-chosen-words', ${environmentId}, 'supervisor',
          'report-supervisor', ${`{"projectId":"${projectId}"}`}, 0, 0)
      `;
      yield* service.stage(reservation, undefined, "lead-chosen-words");
      yield* service.accept(reservation);
      const sent = yield* sql<{ text: string }>`SELECT text FROM fixture_admissions`;
      expect(sent).toHaveLength(1);
      expect(sent[0]!.text).not.toContain("lead-chosen-words");
      expect(
        yield* sql`SELECT json_extract(payload_json, '$.aboutReportId') AS about
          FROM chief_coordination_outbox WHERE kind = 'supervisor-nudge'`,
      ).toEqual([{ about: "lead-chosen-words" }]);
    }).pipe(Effect.provide(openDatabase(dbPath)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

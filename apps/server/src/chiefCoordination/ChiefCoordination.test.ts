import { expect, it } from "@effect/vitest";
import {
  type ChiefCoordinationQuestion,
  EnvironmentId,
  NodeId,
  type OrchestrationV2RuntimeRequest,
  RuntimeRequestId,
  TurnItemId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as FeatureFlags from "@t3tools/shared/FeatureFlags";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ChiefInbox from "../chiefInbox/ChiefInbox.ts";
import * as Coordination from "./ChiefCoordination.ts";
import * as Relay from "./ChiefQuestionRelay.ts";
import * as Reports from "./SupervisorReports.ts";
import * as Route from "./SupervisorRoute.ts";

const environmentId = EnvironmentId.make("local-environment");
const projectId = ProjectId.make("enrolled-project");
const chiefId = ThreadId.make("chief");
const leadId = ThreadId.make("lead");
const workerId = ThreadId.make("worker");
const unrelatedId = ThreadId.make("unrelated");
const owner = { subject: "owner" };
const origin = { environmentId, threadId: workerId };
const key = { originEnvironmentId: environmentId, requestId: "question-1" };
const question = {
  requestId: key.requestId,
  projectId,
  question: "Which verified report should I use?",
  recommendation: "Use the latest",
  consequence: "This changes the report selection.",
  waitingOnAnswer: "The summary is waiting.",
  choices: ["Use the latest", "Use the earlier"],
} as const satisfies ChiefCoordinationQuestion;

const layerFor = (enabled: boolean) =>
  Coordination.layer({ environmentId, enabled, ownerSubject: owner.subject }).pipe(
    Layer.provideMerge(
      Layer.merge(
        Reports.layer({ environmentId, enabled }),
        Route.layer({ environmentId, enabled, liveEnabled: true }),
      ),
    ),
    Layer.provideMerge(ChiefInbox.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const epoch = "2026-01-01T00:00:00.000Z";
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'Project', '/fixture', '[]', ${epoch}, ${epoch})
  `;
  for (const id of [chiefId, leadId, workerId, unrelatedId]) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      )
      VALUES (${id}, ${projectId}, ${id}, 'codex', 'auto', 'default', ${epoch}, ${epoch}, '{}')
    `;
  }
  yield* sql`INSERT INTO chief_inbox_designation VALUES (1, ${chiefId})`;
  yield* sql`INSERT INTO project_leads (project_id, lead_thread_id, state)
    VALUES (${projectId}, ${leadId}, 'bound')`;
  yield* sql`INSERT INTO project_lead_workers (project_id, thread_id, launched_by_thread_id)
    VALUES (${projectId}, ${workerId}, ${leadId})`;
  yield* sql`INSERT INTO chief_coordination_enrollments (project_id, enabled) VALUES (${projectId}, 1)`;
  return sql;
});

it.effect("enrolls only Chief questions with the host owner and an active project Lead", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const service = yield* Coordination.ChiefCoordination;
    yield* sql`DELETE FROM chief_coordination_enrollments`;
    const target = { environmentId, projectId };
    const enroll = { ...target, enrolled: true };
    expect(yield* service.questionEnrollment(owner, target)).toEqual({
      enrolled: false,
      canEnroll: true,
    });
    expect(
      yield* Effect.flip(service.setQuestionEnrollment({ subject: "paired" }, enroll)),
    ).toMatchObject({ reason: "forbidden" });
    expect(
      yield* Effect.flip(
        service.setQuestionEnrollment(owner, {
          ...enroll,
          environmentId: EnvironmentId.make("other-host"),
        }),
      ),
    ).toMatchObject({ reason: "forbidden" });
    expect(yield* Effect.flip(service.submitQuestion(origin, question))).toMatchObject({
      reason: "routing-unavailable",
    });
    yield* sql`UPDATE project_leads SET state = 'suppressed', lead_thread_id = NULL WHERE project_id = ${projectId}`;
    expect(yield* Effect.flip(service.setQuestionEnrollment(owner, enroll))).toMatchObject({
      reason: "routing-unavailable",
    });
    yield* sql`UPDATE project_leads SET state = 'bound', lead_thread_id = ${leadId} WHERE project_id = ${projectId}`;
    yield* sql`DELETE FROM chief_inbox_designation`;
    expect(yield* Effect.flip(service.setQuestionEnrollment(owner, enroll))).toMatchObject({
      reason: "routing-unavailable",
    });
    yield* sql`INSERT INTO chief_inbox_designation VALUES (1, ${chiefId})`;
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(yield* service.setQuestionEnrollment(owner, enroll)).toEqual({
        enrolled: true,
        canEnroll: true,
      });
    }
    expect(
      yield* sql`SELECT enabled, questions_enabled FROM chief_coordination_enrollments`,
    ).toEqual([{ enabled: 0, questions_enabled: 1 }]);
    expect(yield* service.submitQuestion(origin, question)).toMatchObject({ state: "open" });
    yield* service.setQuestionEnrollment(owner, { ...target, enrolled: false });
    expect(yield* sql`SELECT questions_enabled FROM chief_coordination_enrollments`).toEqual([
      { questions_enabled: 0 },
    ]);
    expect(
      yield* Effect.flip(service.submitQuestion(origin, { ...question, requestId: "next" })),
    ).toMatchObject({ reason: "routing-unavailable" });
    expect(yield* service.answerQuestion(owner, key, "Use the latest")).toMatchObject({
      state: "answered",
    });
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("declines new questions while host coordination is disabled", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const service = yield* Coordination.ChiefCoordination;
    expect(
      yield* Effect.flip(
        service.setQuestionEnrollment(owner, { environmentId, projectId, enrolled: true }),
      ),
    ).toMatchObject({ reason: "disabled" });
    expect(
      yield* service.setQuestionEnrollment(owner, { environmentId, projectId, enrolled: false }),
    ).toEqual({ enrolled: false, canEnroll: false });
    expect(yield* Effect.flip(service.submitQuestion(origin, question))).toMatchObject({
      reason: "disabled",
    });
    expect(yield* sql`SELECT 1 FROM chief_coordination_questions`).toEqual([]);
    expect(yield* sql`SELECT 1 FROM chief_coordination_outbox`).toEqual([]);
  }).pipe(Effect.provide(layerFor(false))),
);

it.effect(
  "binds question, user answer, and acknowledgement to one request with atomic outbox writes",
  () =>
    Effect.gen(function* () {
      const sql = yield* seed;
      const service = yield* Coordination.ChiefCoordination;
      const [opened, retried] = yield* Effect.all(
        [service.submitQuestion(origin, question), service.submitQuestion(origin, question)],
        { concurrency: "unbounded" },
      );
      expect(opened).toMatchObject({
        state: "open",
        originThreadId: workerId,
        leadThreadId: leadId,
        chiefThreadId: chiefId,
      });
      expect(retried).toEqual(opened);
      expect(
        yield* Effect.flip(service.submitQuestion(origin, { ...question, question: "Different" })),
      ).toMatchObject({ reason: "conflict" });
      expect(yield* Effect.flip(service.acknowledgeAnswer(origin, key))).toMatchObject({
        reason: "conflict",
      });

      yield* sql`UPDATE chief_coordination_enrollments SET enabled = 0`;
      const answered = yield* service.answerQuestion(owner, key, question.recommendation);
      expect(answered).toMatchObject({
        state: "answered",
        decision: {
          choice: question.recommendation,
          decidedBy: { kind: "user", subject: owner.subject },
        },
      });
      expect(yield* service.answerQuestion(owner, key, question.recommendation)).toEqual(answered);
      expect(
        yield* Effect.flip(service.answerQuestion(owner, key, question.choices[1])),
      ).toMatchObject({
        reason: "conflict",
      });

      const resolved = yield* service.acknowledgeAnswer(origin, key);
      expect(resolved.state).toBe("resolved");
      expect(yield* service.acknowledgeAnswer(origin, key)).toEqual(resolved);
      expect(
        yield* sql`
      SELECT kind, destination_key FROM chief_coordination_outbox ORDER BY rowid
    `,
      ).toEqual([
        { kind: "question-opened", destination_key: chiefId },
        { kind: "question-answered", destination_key: workerId },
        { kind: "question-resolved", destination_key: chiefId },
      ]);
    }).pipe(Effect.provide(layerFor(true))),
);

it.effect("keeps an existing card answerable when new intake is disabled", () =>
  Effect.gen(function* () {
    yield* seed;
    const enabled = yield* Coordination.ChiefCoordination;
    yield* enabled.submitQuestion(origin, question);
    yield* Effect.gen(function* () {
      const disabled = yield* Coordination.ChiefCoordination;
      expect(yield* disabled.hasOutstandingCards).toBe(true);
      expect(yield* Stream.runHead(disabled.cards(owner, chiefId))).toMatchObject({
        _tag: "Some",
        value: [{ requestId: key.requestId, state: "open" }],
      });
      expect(
        yield* Effect.flip(
          disabled.submitQuestion(origin, { ...question, requestId: "new-question" }),
        ),
      ).toMatchObject({ reason: "disabled" });
      yield* disabled.answerQuestion(owner, key, question.recommendation);
      yield* disabled.acknowledgeAnswer(origin, key);
      expect(yield* disabled.hasOutstandingCards).toBe(false);
    }).pipe(
      Effect.provide(
        Coordination.layer({ environmentId, enabled: false, ownerSubject: owner.subject }),
      ),
    );
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("rejects mismatched origins, non-owners, and answers outside the listed choices", () =>
  Effect.gen(function* () {
    yield* seed;
    const service = yield* Coordination.ChiefCoordination;
    expect(
      yield* Effect.flip(service.submitQuestion({ ...origin, threadId: unrelatedId }, question)),
    ).toMatchObject({ reason: "routing-unavailable" });
    expect(
      yield* Effect.flip(
        service.submitQuestion(
          {
            ...origin,
            environmentId: EnvironmentId.make("peer"),
          },
          question,
        ),
      ),
    ).toMatchObject({ reason: "remote-origin" });
    yield* service.submitQuestion(origin, question);
    expect(
      yield* Effect.flip(
        service.answerQuestion({ subject: "agent" }, key, question.recommendation),
      ),
    ).toMatchObject({ reason: "forbidden" });
    expect(
      yield* Effect.flip(service.answerQuestion(owner, key, "Arbitrary action")),
    ).toMatchObject({ reason: "invalid-choice" });
    yield* service.answerQuestion(owner, key, question.recommendation);
    expect(
      yield* Effect.flip(service.acknowledgeAnswer({ ...origin, threadId: leadId }, key)),
    ).toMatchObject({ reason: "forbidden" });
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("rolls back a question when its outbox append fails", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const service = yield* Coordination.ChiefCoordination;
    yield* sql`
      CREATE TRIGGER reject_outbox BEFORE INSERT ON chief_coordination_outbox
      BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END
    `;
    expect(yield* Effect.flip(service.submitQuestion(origin, question))).toMatchObject({
      _tag: "SqlError",
    });
    expect(yield* sql`SELECT 1 FROM chief_coordination_questions`).toEqual([]);
    yield* sql`DROP TRIGGER reject_outbox`;
    expect((yield* service.submitQuestion(origin, question)).state).toBe("open");
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("only streams cards to the owner on the designated thread", () =>
  Effect.gen(function* () {
    yield* seed;
    const service = yield* Coordination.ChiefCoordination;
    const opened = yield* service.submitQuestion(origin, question);
    expect(yield* Stream.runHead(service.cards(owner, chiefId))).toMatchObject({
      _tag: "Some",
      value: [opened],
    });
    expect(yield* Stream.runHead(service.cards(owner, leadId))).toMatchObject({
      _tag: "Some",
      value: [],
    });
    expect(
      yield* Effect.flip(Stream.runHead(service.cards({ subject: "agent" }, chiefId))),
    ).toMatchObject({ reason: "forbidden" });
    yield* service.answerQuestion(owner, key, question.recommendation);
    yield* service.acknowledgeAnswer(origin, key);
    expect(yield* Stream.runHead(service.cards(owner, chiefId))).toMatchObject({
      _tag: "Some",
      value: [],
    });
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("relays an authenticated choice to the originating runtime request exactly once", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const service = yield* Coordination.ChiefCoordination;
    const runtimeRequestId = RuntimeRequestId.make(
      "runtime-request:provider:acpRegistry:provider-turn:provider-turn%3Aprovider%3AacpRegistry%3Anative-turn%3Aprovider-instance%253Afixture-chief-inbox-acp%253Achief-inbox-fixture%253Aturn%253A2:native-request:chief-inbox-fixture%3Aelicitation%3A0:335934fe-f27b-428e-8614-5a694e8604a8",
    );
    const now = DateTime.makeUnsafe(0);
    const nodeId = NodeId.make("question-node");
    const choiceValue = "provider-option-latest";
    const blockedRequestId = RuntimeRequestId.make("runtime-question-blocked");
    const resolved = new Map<string, string | readonly string[]>();
    const closed = new Set<string>();
    let prompt = "Which verified report should I use?";
    const dispatched: unknown[] = [];
    const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getRuntimeRequest: () => Effect.undefined,
      getRuntimeResponseContext: (_threadId, requestId) =>
        Effect.sync(() => ({
          request: closed.has(requestId)
            ? undefined
            : {
                id: requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input" as const,
                status: resolved.has(requestId) ? ("resolved" as const) : ("pending" as const),
                responseCapability: { type: "message" as const },
                createdAt: now,
                resolvedAt: resolved.has(requestId) ? now : null,
                ...(resolved.has(requestId)
                  ? { answers: { report: resolved.get(requestId) } }
                  : {}),
              },
          node: undefined,
          session: undefined,
          item: {
            id: TurnItemId.make("question-item"),
            type: "user_input_request" as const,
            threadId: workerId,
            runId: null,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "waiting" as const,
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            requestId,
            questions: [
              {
                id: "report",
                header: "Report",
                question: prompt,
                options: [
                  {
                    label: "Use the latest",
                    description: "Use the latest report.",
                    value: choiceValue,
                  },
                  { label: "Use the earlier", description: "Use the previous report." },
                ],
                initialAnswer: choiceValue,
              },
            ],
          },
        })),
    });
    const engine = Layer.mock(Orchestrator.OrchestratorV2)({
      dispatch: (command) =>
        Effect.gen(function* () {
          dispatched.push(command);
          if (dispatched.length === 1) {
            return yield* new Orchestrator.OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "fixture: transient rejection",
            });
          }
          resolved.set(runtimeRequestId, choiceValue);
          yield* sql`
            UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved'
            WHERE runtime_request_id = ${runtimeRequestId}
          `.pipe(Effect.orDie);
          return yield* new Orchestrator.OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "fixture: response lost after dispatch committed",
          });
        }),
    });
    const layerServices = Layer.mergeAll(
      projections,
      engine,
      FeatureFlags.layerTest({ chiefCoordination: true }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    );
    yield* Effect.gen(function* () {
      const relay = yield* Relay.ChiefQuestionRelay;
      const inbox = yield* ChiefInbox.ChiefInbox;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* relay.setup;
          // Let the startup sweep finish with no pending requests. The next sweep is in five seconds.
          yield* TestClock.adjust(1);
          const notification = yield* service.cards(owner, chiefId).pipe(
            Stream.filter((cards) => cards.some((card) => card.requestId === runtimeRequestId)),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests
          (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES (${runtimeRequestId}, ${workerId}, ${nodeId}, 'user_input', 'pending', '2026-01-01', '{}')
      `;
          yield* inbox.post(workerId, "The report selection needs an answer.");
          expect(yield* Fiber.join(notification)).toMatchObject({
            _tag: "Some",
            value: [{ requestId: runtimeRequestId, state: "open" }],
          });
          expect(yield* Clock.currentTimeMillis).toBe(1);
          expect(yield* sql`SELECT kind, request_id FROM chief_coordination_outbox`).toEqual([
            { kind: "question-opened", request_id: runtimeRequestId },
          ]);
          expect(dispatched).toEqual([]);
        }),
      );
      const routed = { originEnvironmentId: environmentId, requestId: runtimeRequestId };
      yield* service.answerQuestion(owner, routed, "Use the latest");
      yield* relay.sweepAnswers();
      yield* TestClock.adjust("5 seconds");
      yield* relay.sweepAnswers();
      yield* TestClock.adjust("10 seconds");
      yield* relay.sweepAnswers();
      const closedRequestId = RuntimeRequestId.make("runtime-question-closed-elsewhere");
      const closedKey = { originEnvironmentId: environmentId, requestId: closedRequestId };
      yield* service.submitQuestion(origin, {
        ...question,
        requestId: closedRequestId,
        runtimeQuestion: { id: "report", values: [choiceValue, "earlier"] },
      });
      yield* relay.sweepClosedQuestions();
      expect(
        yield* Effect.flip(service.answerQuestion(owner, closedKey, question.recommendation)),
      ).toMatchObject({ reason: "not-found" });
      const blockedKey = { originEnvironmentId: environmentId, requestId: blockedRequestId };
      yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests
          (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES (${blockedRequestId}, ${workerId}, ${nodeId}, 'user_input', 'pending', '2026-01-01', '{}')
      `;
      yield* service.submitQuestion(origin, {
        ...question,
        requestId: blockedRequestId,
        runtimeQuestion: { id: "report", values: [choiceValue, "earlier"] },
      });
      yield* service.answerQuestion(owner, blockedKey, question.recommendation);
      yield* sql`
        UPDATE chief_coordination_outbox SET attempts = ${Coordination.CHIEF_ANSWER_MAX_ATTEMPTS}
        WHERE request_id = ${blockedRequestId} AND kind = 'question-answered'
      `;
      yield* relay.sweepAnswers();
      expect(yield* Stream.runHead(service.cards(owner, chiefId))).toMatchObject({
        _tag: "Some",
        value: [{ requestId: blockedRequestId, state: "answered", deliveryBlocked: true }],
      });
      closed.add(blockedRequestId);
      yield* sql`
        UPDATE orchestration_v2_projection_runtime_requests SET status = 'cancelled'
        WHERE runtime_request_id = ${blockedRequestId}
      `;
      yield* relay.sweepAnswers();
      expect(
        yield* sql`
        SELECT cancelled_at_ms IS NOT NULL AS cancelled FROM chief_coordination_outbox
        WHERE request_id = ${blockedRequestId} AND kind = 'question-answered'
      `,
      ).toEqual([{ cancelled: 1 }]);
      for (const corrupt of [true, false]) {
        const terminalId = RuntimeRequestId.make(
          corrupt ? "runtime-question-corrupt" : "runtime-question-legacy",
        );
        const terminalKey = { originEnvironmentId: environmentId, requestId: terminalId };
        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests
            (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
          VALUES (${terminalId}, ${workerId}, ${nodeId}, 'user_input', 'pending', '2026-01-01', '{}')
        `;
        yield* service.submitQuestion(origin, {
          ...question,
          requestId: terminalId,
          runtimeQuestion: { id: "report", values: [choiceValue, "Use the earlier"] },
        });
        yield* service.answerQuestion(owner, terminalKey, question.recommendation);
        yield* sql`
          UPDATE chief_coordination_outbox
          SET attempts = ${Coordination.CHIEF_ANSWER_MAX_ATTEMPTS},
            payload_json = CASE WHEN ${corrupt ? 1 : 0} = 1 THEN '{}' ELSE payload_json END
          WHERE request_id = ${terminalId} AND kind = 'question-answered'
        `;
        resolved.set(terminalId, [choiceValue]);
        yield* sql`
          UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved'
          WHERE runtime_request_id = ${terminalId}
        `;
        yield* relay.sweepAnswers();
        expect(
          yield* sql`
          SELECT cancelled_at_ms IS NOT NULL AS cancelled, delivered_at_ms IS NOT NULL AS delivered
          FROM chief_coordination_outbox WHERE request_id = ${terminalId} AND kind = 'question-answered'
        `,
        ).toEqual([{ cancelled: corrupt ? 1 : 0, delivered: corrupt ? 0 : 1 }]);
      }
      const blankRequestId = RuntimeRequestId.make("runtime-question-blank");
      prompt = " ";
      yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests
          (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES (${blankRequestId}, ${workerId}, ${nodeId}, 'user_input', 'pending', '2026-01-01', '{}')
      `;
      yield* relay.sweepQuestions();
      expect(yield* sql`SELECT request_id FROM chief_coordination_unrouted_requests`).toEqual([
        { request_id: blankRequestId },
      ]);
      expect(dispatched).toHaveLength(2);
      expect(dispatched[0]).toMatchObject({
        commandId: `server:chief-question:${runtimeRequestId}:0`,
      });
      expect(dispatched.slice(1)).toEqual([
        {
          type: "runtime-request.respond",
          commandId: `server:chief-question:${runtimeRequestId}:1`,
          threadId: workerId,
          requestId: runtimeRequestId,
          answers: { report: choiceValue },
        },
      ]);
      expect(yield* Stream.runHead(service.cards(owner, chiefId))).toMatchObject({
        _tag: "Some",
        value: [],
      });
    }).pipe(
      Effect.provide(
        Relay.layer.pipe(Layer.provideMerge(ChiefInbox.layer), Layer.provide(layerServices)),
      ),
    );
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("holds a card on a healthy live route until it is released, then closes its report", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const service = yield* Coordination.ChiefCoordination;
    yield* sql`
      INSERT INTO auth_sessions (session_id, subject, scopes, method, client_device_type, issued_at, expires_at)
      VALUES ('supervisor', 'supervisor-service', '[]', 'bearer-access-token', 'bot',
        '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')
    `;
    yield* sql`
      UPDATE chief_coordination_enrollments SET route_mode = 'live',
        route_environment_id = ${environmentId}, route_lead_thread_id = ${leadId},
        supervisor_peer_session_id = 'supervisor'
    `;
    yield* service.submitQuestion(origin, question);
    const cards = Stream.runHead(service.cards(owner, chiefId)).pipe(
      Effect.map((head) => (head._tag === "Some" ? head.value : [])),
    );
    const report = sql<{ id: string; closed: number }>`
      SELECT request_id AS id, closed_at_ms IS NOT NULL AS closed
      FROM chief_coordination_outbox WHERE kind = 'report-supervisor'
    `;
    expect(yield* cards).toEqual([]);
    expect(yield* report).toEqual([{ id: `question:${key.requestId}`, closed: 0 }]);

    yield* service.release(key.requestId);
    expect(yield* cards).toMatchObject([{ requestId: key.requestId, state: "open" }]);
    yield* service.answerQuestion(owner, key, question.recommendation);
    yield* service.acknowledgeAnswer(origin, key);
    expect(yield* report).toEqual([{ id: `question:${key.requestId}`, closed: 1 }]);
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("records an answer given outside the Chief card, and dismisses only without one", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const service = yield* Coordination.ChiefCoordination;
    const requests = new Map<string, Partial<OrchestrationV2RuntimeRequest>>();
    const nodeId = NodeId.make("question-node");
    const now = DateTime.makeUnsafe(0);
    const failures = new Map<string, ProjectionStore.ProjectionStoreV2Error>();
    const request = (requestId: RuntimeRequestId) => ({
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "resolved" as const,
      responseCapability: { type: "message" as const },
      createdAt: now,
      resolvedAt: now,
      ...requests.get(requestId),
    });
    const layerServices = Layer.mergeAll(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getRuntimeRequest: (_threadId, requestId) => {
          const failure = failures.get(requestId);
          return failure === undefined
            ? Effect.sync(() => request(requestId))
            : Effect.fail(failure);
        },
        getRuntimeResponseContext: (_threadId, requestId) =>
          Effect.sync(() => ({
            request: request(requestId),
            node: undefined,
            session: undefined,
            item: {
              id: TurnItemId.make("question-item"),
              type: "user_input_request" as const,
              threadId: workerId,
              runId: null,
              nodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed" as const,
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              requestId,
              questions: [
                {
                  id: "report",
                  header: "Report",
                  question: question.question,
                  options: question.choices.map((label, index) => ({
                    label,
                    description: label,
                    value: `value-${index}`,
                  })),
                },
              ],
            },
          })),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({}),
      FeatureFlags.layerTest({ chiefCoordination: true }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    );
    const user = { kind: "user", subject: "thread-response" };
    const cases = [
      {
        requestId: "thread-answer",
        resolved: { answers: { report: "value-0" } },
        decision: { choice: "Use the latest", decidedBy: user },
      },
      {
        requestId: "agent-answer",
        resolved: { answers: { report: "value-1" }, answeredByAgent: { senderThreadId: leadId } },
        decision: { choice: "Use the earlier", decidedBy: { kind: "agent", subject: leadId } },
      },
      {
        requestId: "typed-answer",
        resolved: { answers: { report: "Neither report" } },
        decision: { choice: "Neither report", decidedBy: user },
      },
      {
        requestId: "overtaken-card",
        card: "Use the latest",
        resolved: { answers: { report: "value-1" } },
        decision: { choice: "Use the earlier", decidedBy: user },
      },
      {
        requestId: "linked-answer",
        resolved: {
          answers: { report: ["value-0"] },
          answeredByAgent: {
            linkedSender: { environmentId, threadId: leadId, title: "Lead" },
          },
        },
        decision: {
          choice: "Use the latest",
          decidedBy: { kind: "agent", subject: `${environmentId}:${leadId}` },
        },
      },
      {
        requestId: "missing-thread",
        resolved: {},
        failure: new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: workerId }),
        decision: null,
      },
      { requestId: "cancelled", resolved: { decision: "cancel" as const }, decision: null },
    ];
    yield* Effect.gen(function* () {
      const relay = yield* Relay.ChiefQuestionRelay;
      for (const { requestId, card, resolved, failure, decision } of cases) {
        // The card answer needs a pending request; the thread answers before the relay delivers it.
        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests
            (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
          VALUES (${requestId}, ${workerId}, ${nodeId}, 'user_input', 'pending', '2026-01-01', '{}')
        `;
        yield* service.submitQuestion(origin, {
          ...question,
          requestId,
          runtimeQuestion: { id: "report", values: ["value-0", "value-1"] },
        });
        if (card !== undefined) {
          yield* service.answerQuestion(owner, { ...key, requestId }, card);
        }
        requests.set(requestId, resolved);
        if (failure !== undefined) failures.set(requestId, failure);
        yield* sql`
          UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved'
          WHERE runtime_request_id = ${requestId}
        `;
        yield* relay.sweepClosedQuestions();
        yield* relay.sweepAnswers();

        const [row] = yield* sql<{ decision: string | null; dismissed: number }>`
          SELECT decision_json AS decision, dismissed_at_ms IS NOT NULL AS dismissed
          FROM chief_coordination_questions WHERE request_id = ${requestId}
        `;
        expect(row).toEqual({
          decision: decision === null ? null : expect.any(String),
          dismissed: decision === null ? 1 : 0,
        });
        if (row?.decision != null) expect(JSON.parse(row.decision)).toEqual(decision);
        expect(
          yield* sql`
            SELECT delivered_at_ms IS NOT NULL AS delivered FROM chief_coordination_outbox
            WHERE request_id = ${requestId} AND kind = 'question-answered'
          `,
        ).toEqual(decision === null ? [] : [{ delivered: 1 }]);
        expect(
          yield* sql`
            SELECT 1 AS sent FROM chief_coordination_outbox
            WHERE request_id = ${requestId} AND kind = 'question-resolved'
          `,
        ).toEqual(decision === null ? [] : [{ sent: 1 }]);
      }
      for (const requestId of ["a-busy", "b-answered"]) {
        yield* service.submitQuestion(origin, {
          ...question,
          requestId,
          runtimeQuestion: { id: "report", values: ["value-0", "value-1"] },
        });
        requests.set(requestId, { answers: { report: "value-0" } });
      }
      failures.set(
        "a-busy",
        new ProjectionStore.ProjectionStoreReadError({ threadId: workerId, cause: "busy" }),
      );
      yield* relay.sweepClosedQuestions();
      expect(
        yield* sql`
          SELECT request_id AS id, decision_json IS NOT NULL AS decided,
            dismissed_at_ms IS NOT NULL AS dismissed
          FROM chief_coordination_questions WHERE request_id IN ('a-busy', 'b-answered')
          ORDER BY request_id
        `,
      ).toEqual([
        { id: "a-busy", decided: 0, dismissed: 0 },
        { id: "b-answered", decided: 1, dismissed: 0 },
      ]);
    }).pipe(
      Effect.provide(
        Relay.layer.pipe(Layer.provide(ChiefInbox.layer), Layer.provide(layerServices)),
      ),
    );
  }).pipe(Effect.provide(layerFor(true))),
);

import {
  ChiefCoordinationRecord,
  CommandId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ChiefCoordination from "./ChiefCoordination.ts";

const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(ChiefCoordinationRecord));

const make = Effect.gen(function* () {
  const { chiefCoordination: enabled } = yield* FeatureFlags.FeatureFlags;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const coordination = yield* ChiefCoordination.ChiefCoordination;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const cursor = yield* Ref.make("");

  const capture = Effect.fn("ChiefQuestionRelay.capture")(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    projectId: ProjectId,
  ) {
    const { request, item } = yield* projections.getRuntimeResponseContext(threadId, requestId);
    if (
      request?.kind !== "user_input" ||
      request.status !== "pending" ||
      request.responseCapability.type === "not_resumable" ||
      item?.type !== "user_input_request" ||
      item.questions.length !== 1
    )
      return;

    const question = item.questions[0];
    if (
      question === undefined ||
      question.multiSelect === true ||
      question.allowCustomAnswer === true ||
      question.options.length < 2 ||
      question.options.length > 5
    )
      return;
    const choices = question.options.map((option) => option.label);
    if (new Set(choices).size !== choices.length || choices.some((choice) => choice.length > 120))
      return;
    const options = question.options.map((option) => option.value ?? option.label);
    if (new Set(options).size !== options.length) return;
    const recommendation =
      question.options.find((option) => (option.value ?? option.label) === question.initialAnswer)
        ?.label ?? null;
    const consequence = question.options
      .map((option) => `${option.label}: ${option.description}`)
      .join("\n");
    if (
      question.question.length > 2000 ||
      question.header.length > 2000 ||
      consequence.length > 2000
    )
      return;

    yield* coordination.submitQuestion(
      { environmentId, threadId },
      {
        requestId,
        projectId,
        question: question.question,
        recommendation,
        consequence,
        waitingOnAnswer: question.header,
        choices,
        runtimeQuestion: { id: question.id, values: options },
      },
    );
  });

  const deliver = Effect.fn("ChiefQuestionRelay.deliver")(function* (
    card: ChiefCoordinationRecord,
  ) {
    const { decision, question, originThreadId, requestId } = card;
    const route = question.runtimeQuestion;
    if (decision === null || route === undefined || card.originEnvironmentId !== environmentId)
      return false;
    const optionIndex = question.choices.indexOf(decision.choice);
    const value = route.values[optionIndex];
    if (value === undefined) return false;
    const runtimeRequestId = RuntimeRequestId.make(requestId);
    const commandId = CommandId.make(`server:chief-question:${runtimeRequestId}`);
    const response = yield* projections.getRuntimeResponseContext(originThreadId, runtimeRequestId);
    const nativeQuestion =
      response.item?.type === "user_input_request" && response.item.questions.length === 1
        ? response.item.questions[0]
        : undefined;
    if (
      response.request?.kind !== "user_input" ||
      nativeQuestion === undefined ||
      nativeQuestion.id !== route.id ||
      nativeQuestion.multiSelect === true ||
      nativeQuestion.allowCustomAnswer === true ||
      nativeQuestion.options.length !== route.values.length ||
      nativeQuestion.options.some(
        (option, index) =>
          option.label !== question.choices[index] ||
          (option.value ?? option.label) !== route.values[index],
      )
    )
      return false;

    if (response.request.status === "pending") {
      yield* engine.dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId: originThreadId,
        requestId: runtimeRequestId,
        answers: { [route.id]: [value] },
      });
    } else {
      const existing = response.request.answers?.[route.id];
      if (
        response.request.status !== "resolved" ||
        !Array.isArray(existing) ||
        existing.length !== 1 ||
        existing[0] !== value
      )
        return false;
    }

    yield* coordination.acknowledgeAnswer({ environmentId, threadId: originThreadId }, card);
    return true;
  });

  const sweepQuestions = Effect.fn("ChiefQuestionRelay.sweepQuestions")(function* () {
    if (!enabled) return;
    const after = yield* Ref.get(cursor);
    const rows = yield* sql<{ threadId: string; requestId: string; projectId: string }>`
      SELECT r.thread_id AS threadId, r.runtime_request_id AS requestId, thread.project_id AS projectId
      FROM orchestration_v2_projection_runtime_requests AS r
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = r.thread_id
      JOIN chief_coordination_enrollments AS enrolled ON enrolled.project_id = thread.project_id
      JOIN project_leads AS lead ON lead.project_id = enrolled.project_id
      WHERE r.kind = 'user_input' AND r.status = 'pending' AND r.runtime_request_id > ${after}
        AND enrolled.enabled = 1 AND lead.state = 'bound'
        AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
        AND json_extract(thread.payload_json, '$.linkOrigin') IS NULL
        AND (thread.thread_id = lead.lead_thread_id OR EXISTS (
          SELECT 1 FROM project_lead_workers AS worker
          WHERE worker.thread_id = thread.thread_id AND worker.project_id = thread.project_id
            AND worker.launched_by_thread_id = lead.lead_thread_id
        ))
        AND NOT EXISTS (
          SELECT 1 FROM chief_coordination_questions AS question
          WHERE question.origin_environment_id = ${environmentId}
            AND question.request_id = r.runtime_request_id
        )
      ORDER BY r.runtime_request_id
      LIMIT 32
    `.pipe(NodeSqliteClient.readOnly);

    yield* Ref.set(cursor, rows.at(-1)?.requestId ?? "");
    for (const row of rows) {
      yield* capture(
        ThreadId.make(row.threadId),
        RuntimeRequestId.make(row.requestId),
        ProjectId.make(row.projectId),
      ).pipe(Effect.ignore);
    }
  });

  const sweepAnswers = Effect.fn("ChiefQuestionRelay.sweepAnswers")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{
      rowId: number;
      payload: string;
      attempts: number;
    }>`
      SELECT rowid AS rowId, payload_json AS payload, attempts
      FROM chief_coordination_outbox
      WHERE origin_environment_id = ${environmentId} AND destination_environment_id = ${environmentId}
        AND kind = 'question-answered' AND delivered_at_ms IS NULL AND cancelled_at_ms IS NULL
        AND available_at_ms <= ${now} AND attempts < ${ChiefCoordination.CHIEF_ANSWER_MAX_ATTEMPTS}
        AND json_extract(payload_json, '$.question.runtimeQuestion.id') IS NOT NULL
      ORDER BY available_at_ms, rowid
      LIMIT 20
    `.pipe(NodeSqliteClient.readOnly);
    for (const row of rows) {
      const success = yield* decodeRecord(row.payload).pipe(
        Effect.flatMap(deliver),
        Effect.orElseSucceed(() => false),
      );
      if (!success) {
        const retryAt = now + 5_000 * 2 ** row.attempts;
        yield* coordination.retryAnswer(row.rowId, row.attempts, retryAt);
      }
    }
  });

  const tick = sweepQuestions().pipe(Effect.andThen(sweepAnswers));
  const setup = Effect.gen(function* () {
    if (!enabled) {
      const [outstanding] = yield* sql`
        SELECT 1 FROM chief_coordination_questions
        WHERE origin_environment_id = ${environmentId} AND acknowledged_at_ms IS NULL
        LIMIT 1
      `.pipe(NodeSqliteClient.readOnly);
      if (outstanding === undefined) return;
    }
    yield* forkParked(
      tick.pipe(
        Effect.catch(() => Effect.logWarning("Chief question delivery could not check its outbox")),
        Effect.repeat(Schedule.spaced("5 seconds")),
        Effect.asVoid,
      ),
    );
  });
  return { setup, sweepQuestions, sweepAnswers };
});

export class ChiefQuestionRelay extends Context.Service<
  ChiefQuestionRelay,
  Effect.Success<typeof make>
>()("t3/chiefCoordination/ChiefQuestionRelay") {}

export const layer = Layer.effect(ChiefQuestionRelay, make);
export const layerMaintenance = Layer.effectDiscard(
  ChiefQuestionRelay.use((relay) => relay.setup),
).pipe(Layer.provide(layer));

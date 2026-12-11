import {
  ChiefCoordinationRecord,
  ChiefCoordinationRequestIdLimit,
  CommandId,
  type OrchestrationV2RuntimeRequest,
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
import * as Stream from "effect/Stream";

import * as ChiefInbox from "../chiefInbox/ChiefInbox.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ChiefCoordination from "./ChiefCoordination.ts";

const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(ChiefCoordinationRecord));

/** The single-choice answer a resolved request holds. A cancelled or skipped question has none. */
const resolvedAnswer = (request: OrchestrationV2RuntimeRequest | undefined, questionId: string) => {
  if (request?.kind !== "user_input" || request.status !== "resolved") return null;
  const answer = request.answers?.[questionId];
  const value = Array.isArray(answer) && answer.length === 1 ? answer[0] : answer;
  return typeof value === "string" && value.trim().length > 0 ? value : null;
};

const make = Effect.gen(function* () {
  const { chiefCoordination: enabled } = yield* FeatureFlags.FeatureFlags;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const inbox = yield* ChiefInbox.ChiefInbox;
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
    if (requestId.length > ChiefCoordinationRequestIdLimit) return false;
    const { request, item } = yield* projections.getRuntimeResponseContext(threadId, requestId);
    if (
      request?.kind !== "user_input" ||
      request.status !== "pending" ||
      request.responseCapability.type === "not_resumable" ||
      item?.type !== "user_input_request" ||
      item.questions.length !== 1
    )
      return null;

    const question = item.questions[0];
    if (
      question === undefined ||
      question.multiSelect === true ||
      question.allowCustomAnswer === true ||
      question.options.length < 2 ||
      question.options.length > 5
    )
      return false;
    const choices = question.options.map((option) => option.label);
    if (
      new Set(choices).size !== choices.length ||
      choices.some((choice) => choice.length > 120 || choice.trim().length === 0)
    )
      return false;
    const options = question.options.map((option) => option.value ?? option.label);
    if (
      new Set(options).size !== options.length ||
      options.some((value) => value.length > 512 || value.trim().length === 0) ||
      question.id.length > 256 ||
      question.header.trim().length === 0
    )
      return false;
    const recommendation =
      question.options.find((option) => (option.value ?? option.label) === question.initialAnswer)
        ?.label ?? null;
    const consequence = question.options
      .map((option) => `${option.label}: ${option.description}`)
      .join("\n");
    if (
      question.question.length > 2000 ||
      question.question.trim().length === 0 ||
      question.header.length > 2000 ||
      consequence.length > 2000
    )
      return false;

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
    return true;
  });

  const deliver = Effect.fn("ChiefQuestionRelay.deliver")(function* (
    card: ChiefCoordinationRecord,
    attempt: number,
  ) {
    const { decision, question, originThreadId, requestId } = card;
    const route = question.runtimeQuestion;
    if (decision === null || route === undefined || card.originEnvironmentId !== environmentId)
      return false;
    const optionIndex = question.choices.indexOf(decision.choice);
    const value = route.values[optionIndex];
    if (value === undefined) return false;
    const runtimeRequestId = RuntimeRequestId.make(requestId);
    const commandId = CommandId.make(`server:chief-question:${runtimeRequestId}:${attempt}`);
    const [activeOrigin] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_threads
      WHERE thread_id = ${originThreadId} AND project_id = ${card.projectId}
        AND archived_at IS NULL AND deleted_at IS NULL
        AND json_extract(payload_json, '$.linkOrigin') IS NULL
    `.pipe(NodeSqliteClient.readOnly);
    if (activeOrigin === undefined) return false;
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
      // A reopened projection can become pending after the sweep selected a closed origin.
      if (attempt >= ChiefCoordination.CHIEF_ANSWER_MAX_ATTEMPTS) return null;
      yield* engine.dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId: originThreadId,
        requestId: runtimeRequestId,
        answers: { [route.id]: value },
      });
    } else {
      const answered = resolvedAnswer(response.request, route.id);
      if (answered !== null && answered !== value) {
        // Someone answered the origin question differently before this card's answer arrived.
        yield* coordination.recordRuntimeAnswer(
          requestId,
          answered,
          response.request.answeredByAgent,
        );
        return true;
      }
      const existing = response.request.answers?.[route.id];
      // Earlier ACP deliveries could cancel a scalar choice when given an array.
      const legacyArrayAccepted =
        response.request.responseCapability.type === "message" ||
        response.session?.driver === "codex" ||
        response.session?.driver === "claudeAgent";
      const matches =
        existing === value ||
        (legacyArrayAccepted &&
          Array.isArray(existing) &&
          existing.length === 1 &&
          existing[0] === value);
      if (response.request.status !== "resolved" || !matches) return false;
    }

    yield* coordination.acknowledgeAnswer({ environmentId, threadId: originThreadId }, card);
    return true;
  });

  const sweepQuestions = Effect.fn("ChiefQuestionRelay.sweepQuestions")(function* (arrival?: {
    readonly senderId: ThreadId;
    readonly chiefId: ThreadId;
  }) {
    if (!enabled) return;
    const after = arrival === undefined ? yield* Ref.get(cursor) : "";
    const rows = yield* sql<{ threadId: string; requestId: string; projectId: string }>`
      SELECT r.thread_id AS threadId, r.runtime_request_id AS requestId, thread.project_id AS projectId
      FROM orchestration_v2_projection_runtime_requests AS r
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = r.thread_id
      JOIN chief_coordination_enrollments AS enrolled ON enrolled.project_id = thread.project_id
      JOIN projection_projects AS project ON project.project_id = thread.project_id
      JOIN project_leads AS lead ON lead.project_id = enrolled.project_id
      WHERE r.kind = 'user_input' AND r.status = 'pending' AND r.runtime_request_id > ${after}
        ${
          arrival === undefined
            ? sql``
            : sql`AND r.thread_id = ${arrival.senderId}
          AND EXISTS (SELECT 1 FROM chief_inbox_designation WHERE thread_id = ${arrival.chiefId})`
        }
        AND COALESCE(enrolled.questions_enabled, enrolled.enabled) = 1 AND lead.state = 'bound'
        AND project.archived_at IS NULL AND project.deleted_at IS NULL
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
        AND NOT EXISTS (
          SELECT 1 FROM chief_coordination_unrouted_requests AS ignored
          WHERE ignored.request_id = r.runtime_request_id
        )
      ORDER BY r.runtime_request_id
      LIMIT 32
    `.pipe(NodeSqliteClient.readOnly);

    if (arrival === undefined) {
      yield* Ref.set(cursor, rows.length === 32 ? (rows.at(-1)?.requestId ?? "") : "");
    }
    for (const row of rows) {
      const captured = yield* capture(
        ThreadId.make(row.threadId),
        RuntimeRequestId.make(row.requestId),
        ProjectId.make(row.projectId),
      ).pipe(Effect.orElseSucceed(() => null));
      if (captured === false) {
        yield* sql`
          INSERT OR IGNORE INTO chief_coordination_unrouted_requests (request_id)
          SELECT runtime_request_id FROM orchestration_v2_projection_runtime_requests
          WHERE runtime_request_id = ${row.requestId} AND status = 'pending'
        `;
      }
    }
  });

  const sweepAnswers = Effect.fn("ChiefQuestionRelay.sweepAnswers")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{
      rowId: number;
      payload: string;
      attempts: number;
      requestId: string;
      threadId: string;
    }>`
      SELECT outbox.rowid AS rowId, outbox.payload_json AS payload, outbox.attempts,
        question.request_id AS requestId, question.origin_thread_id AS threadId
      FROM chief_coordination_outbox AS outbox
      JOIN chief_coordination_questions AS question
        ON question.origin_environment_id = outbox.origin_environment_id AND question.request_id = outbox.request_id
      WHERE outbox.origin_environment_id = ${environmentId} AND outbox.destination_environment_id = ${environmentId}
        AND outbox.kind = 'question-answered' AND outbox.delivered_at_ms IS NULL AND outbox.cancelled_at_ms IS NULL
        AND json_extract(question.question_json, '$.runtimeQuestion.id') IS NOT NULL
        AND outbox.available_at_ms <= ${now}
        AND (
          outbox.attempts < ${ChiefCoordination.CHIEF_ANSWER_MAX_ATTEMPTS}
          OR NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
            JOIN orchestration_v2_projection_threads AS origin ON origin.thread_id = request.thread_id
            WHERE request.thread_id = question.origin_thread_id AND request.runtime_request_id = question.request_id
              AND request.kind = 'user_input' AND request.status = 'pending'
              AND origin.archived_at IS NULL AND origin.deleted_at IS NULL AND origin.project_id = question.project_id
              AND json_extract(origin.payload_json, '$.linkOrigin') IS NULL
          )
        )
      ORDER BY outbox.available_at_ms, outbox.rowid
      LIMIT 20
    `.pipe(NodeSqliteClient.readOnly);
    for (const row of rows) {
      const card = yield* decodeRecord(row.payload).pipe(Effect.orElseSucceed(() => null));
      if (
        card === null ||
        card.requestId !== row.requestId ||
        card.originThreadId !== row.threadId
      ) {
        yield* coordination.dismiss(row.requestId, ThreadId.make(row.threadId));
        continue;
      }
      const success = yield* deliver(card, row.attempts).pipe(Effect.orElseSucceed(() => null));
      if (success === false) {
        yield* coordination.dismiss(card.requestId, card.originThreadId);
      } else if (success === null) {
        const retryAt = now + 5_000 * 2 ** row.attempts;
        yield* coordination.retryAnswer(row.rowId, row.attempts, retryAt);
      }
    }
  });

  const sweepClosedQuestions = Effect.fn("ChiefQuestionRelay.sweepClosedQuestions")(function* () {
    const rows = yield* sql<{ requestId: string; threadId: string; questionId: string }>`
      SELECT question.request_id AS requestId, question.origin_thread_id AS threadId,
        json_extract(question.question_json, '$.runtimeQuestion.id') AS questionId
      FROM chief_coordination_questions AS question
      WHERE question.origin_environment_id = ${environmentId}
        AND question.acknowledged_at_ms IS NULL AND question.dismissed_at_ms IS NULL
        AND question.decision_json IS NULL
        AND json_extract(question.question_json, '$.runtimeQuestion.id') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
          JOIN orchestration_v2_projection_threads AS origin ON origin.thread_id = request.thread_id
          WHERE origin.archived_at IS NULL AND origin.deleted_at IS NULL
            AND origin.project_id = question.project_id
            AND request.runtime_request_id = question.request_id AND request.thread_id = question.origin_thread_id
            AND request.kind = 'user_input' AND request.status = 'pending'
        )
      LIMIT 32
    `.pipe(NodeSqliteClient.readOnly);
    for (const row of rows) {
      const threadId = ThreadId.make(row.threadId);
      yield* Effect.gen(function* () {
        const request = yield* projections
          .getRuntimeRequest(threadId, RuntimeRequestId.make(row.requestId))
          .pipe(
            // These never read successfully later. Other failures keep the card for the next sweep.
            Effect.catchTags({
              ProjectionStoreThreadNotFoundError: () => Effect.undefined,
              ProjectionStoreReadError: (error) =>
                Schema.isSchemaError(error.cause) ? Effect.undefined : Effect.fail(error),
            }),
          );
        const answered = resolvedAnswer(request, row.questionId);
        if (answered === null) {
          yield* coordination.dismiss(row.requestId, threadId);
        } else {
          yield* coordination.recordRuntimeAnswer(
            row.requestId,
            answered,
            request?.answeredByAgent,
          );
        }
      }).pipe(Effect.catch(() => Effect.logWarning("Could not close a Chief question")));
    }
  });

  const hasRelayWork = sql`
    SELECT 1 FROM chief_coordination_questions
    WHERE origin_environment_id = ${environmentId}
      AND acknowledged_at_ms IS NULL AND dismissed_at_ms IS NULL AND decision_json IS NULL
      AND json_extract(question_json, '$.runtimeQuestion.id') IS NOT NULL
    UNION ALL
    SELECT 1 FROM chief_coordination_outbox AS outbox
    JOIN chief_coordination_questions AS question
      ON question.origin_environment_id = outbox.origin_environment_id AND question.request_id = outbox.request_id
    WHERE outbox.origin_environment_id = ${environmentId} AND outbox.kind = 'question-answered'
      AND outbox.delivered_at_ms IS NULL AND outbox.cancelled_at_ms IS NULL
      AND json_extract(question.question_json, '$.runtimeQuestion.id') IS NOT NULL
    LIMIT 1
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.length > 0),
  );

  const setup = Effect.gen(function* () {
    if (!enabled && !(yield* hasRelayWork)) return;
    const tick = sweepClosedQuestions().pipe(
      Effect.andThen(sweepQuestions()),
      Effect.andThen(sweepAnswers),
      Effect.andThen(enabled ? Effect.succeed(true) : hasRelayWork),
      Effect.catch(() =>
        Effect.logWarning("Chief question delivery could not check its outbox").pipe(
          Effect.as(true),
        ),
      ),
    );
    if (!enabled) {
      // Keep observing exhausted answers until the origin closes.
      yield* forkParked(
        tick.pipe(
          Effect.repeat({ schedule: Schedule.spaced("5 seconds"), until: (more) => !more }),
          Effect.asVoid,
        ),
      );
      return;
    }

    const reports = yield* inbox.reportArrivals;
    const ticks = Stream.fromSchedule(Schedule.spaced("5 seconds")).pipe(
      Stream.map(() => null),
      Stream.prepend([null]),
    );
    yield* forkParked(
      Stream.merge(ticks, reports).pipe(
        Stream.runForEach((arrival) =>
          arrival === null
            ? Effect.asVoid(tick)
            : sweepQuestions(arrival).pipe(
                Effect.catch(() =>
                  Effect.logWarning("Could not check the Chief report sender for an open question"),
                ),
              ),
        ),
      ),
    );
  });
  return { setup, sweepQuestions, sweepAnswers, sweepClosedQuestions };
});

export class ChiefQuestionRelay extends Context.Service<
  ChiefQuestionRelay,
  Effect.Success<typeof make>
>()("t3/chiefCoordination/ChiefQuestionRelay") {}

export const layer = Layer.effect(ChiefQuestionRelay, make);
export const layerMaintenance = Layer.effectDiscard(
  ChiefQuestionRelay.use((relay) => relay.setup),
).pipe(Layer.provide(layer));

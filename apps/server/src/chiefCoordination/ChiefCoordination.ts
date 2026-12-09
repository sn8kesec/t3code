import {
  ChiefCoordinationDecision,
  ChiefCoordinationQuestion,
  ChiefCoordinationRecord,
  type ChiefCoordinationRequestKey,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const OPEN_QUESTION_LIMIT = 200;

interface HostConfiguration {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  readonly ownerSubject: string;
}

interface AuthenticatedOrigin {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

class CoordinationError extends Schema.TaggedError<CoordinationError>()("CoordinationError", {
  reason: Schema.Literals([
    "disabled",
    "forbidden",
    "invalid-question",
    "invalid-choice",
    "routing-unavailable",
    "backpressure",
    "not-found",
    "conflict",
  ]),
}) {}

const decodeQuestionInput = Schema.decodeUnknownEffect(ChiefCoordinationQuestion);
const QuestionJson = Schema.fromJsonString(ChiefCoordinationRecord.fields.question);
const DecisionJson = Schema.fromJsonString(ChiefCoordinationDecision);
const decodeQuestion = Schema.decodeUnknownEffect(QuestionJson);
const decodeDecision = Schema.decodeUnknownEffect(DecisionJson);
const encodeQuestion = Schema.encodeEffect(QuestionJson);
const encodeDecision = Schema.encodeEffect(DecisionJson);
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(ChiefCoordinationRecord));
const decodeRecord = Schema.decodeUnknownEffect(ChiefCoordinationRecord);

interface QuestionRow {
  readonly project_id: string;
  readonly origin_thread_id: string;
  readonly lead_thread_id: string;
  readonly chief_thread_id: string;
  readonly question_json: string;
  readonly decision_json: string | null;
  readonly acknowledged_at_ms: number | null;
}

const make = Effect.fn("ChiefCoordination.make")(function* (host: HostConfiguration) {
  const sql = yield* SqlClient.SqlClient;

  const readQuestion = Effect.fn("ChiefCoordination.readQuestion")(function* (
    key: ChiefCoordinationRequestKey,
  ) {
    const [row] = yield* sql<QuestionRow>`
      SELECT project_id, origin_thread_id, lead_thread_id, chief_thread_id,
        question_json, decision_json, acknowledged_at_ms
      FROM chief_coordination_questions
      WHERE origin_environment_id = ${key.originEnvironmentId} AND request_id = ${key.requestId}
    `;
    if (row === undefined) return null;
    const decision = row.decision_json === null ? null : yield* decodeDecision(row.decision_json);
    return yield* decodeRecord({
      ...key,
      projectId: row.project_id,
      originThreadId: row.origin_thread_id,
      leadThreadId: row.lead_thread_id,
      chiefThreadId: row.chief_thread_id,
      question: yield* decodeQuestion(row.question_json),
      decision,
      state: row.acknowledged_at_ms !== null ? "resolved" : decision === null ? "open" : "answered",
    });
  });

  const requireQuestion = Effect.fn("ChiefCoordination.requireQuestion")(function* (
    key: ChiefCoordinationRequestKey,
  ) {
    const question = yield* readQuestion(key);
    if (question === null) return yield* new CoordinationError({ reason: "not-found" });
    return question;
  });

  const activeChief = sql<{ threadId: string }>`
    SELECT t.thread_id AS threadId
    FROM chief_inbox_designation AS d
    JOIN orchestration_v2_projection_threads AS t ON t.thread_id = d.thread_id
    WHERE t.archived_at IS NULL AND t.deleted_at IS NULL
      AND json_extract(t.payload_json, '$.linkOrigin') IS NULL
  `;

  const enqueue = Effect.fn("ChiefCoordination.enqueue")(function* (
    record: ChiefCoordinationRecord,
    kind: "question-opened" | "question-answered" | "question-resolved",
    destinationThreadId: ThreadId,
    now: number,
  ) {
    yield* sql`
      INSERT INTO chief_coordination_outbox (
        origin_environment_id, request_id, destination_environment_id, destination_key,
        kind, payload_json, created_at_ms, available_at_ms
      ) VALUES (
        ${record.originEnvironmentId}, ${record.requestId}, ${host.environmentId},
        ${destinationThreadId}, ${kind}, ${yield* encodeRecord(record)}, ${now}, ${now}
      )
    `;
  });

  // Transports must derive actors from authenticated sessions. An input schema never accepts an actor.
  const submitQuestion = Effect.fn("ChiefCoordination.submitQuestion")(function* (
    origin: AuthenticatedOrigin,
    input: ChiefCoordinationQuestion,
  ) {
    if (origin.environmentId !== host.environmentId) {
      return yield* new CoordinationError({ reason: "forbidden" });
    }
    const { projectId, requestId, ...question } = yield* decodeQuestionInput(input);
    if (
      !question.choices.includes(question.recommendation) ||
      new Set(question.choices).size !== question.choices.length ||
      [question.question, question.waitingOnAnswer, question.consequence, ...question.choices].some(
        (text) => text.trim().length === 0,
      )
    ) {
      return yield* new CoordinationError({ reason: "invalid-question" });
    }
    const [sender] = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${origin.threadId} AND project_id = ${projectId}
          AND archived_at IS NULL AND deleted_at IS NULL
          AND json_extract(payload_json, '$.linkOrigin') IS NULL
      `;
    if (sender === undefined) return yield* new CoordinationError({ reason: "forbidden" });

    const key = { originEnvironmentId: origin.environmentId, requestId };
    const previous = yield* readQuestion(key);
    if (previous !== null) {
      if (
        previous.originThreadId !== origin.threadId ||
        previous.projectId !== projectId ||
        (yield* encodeQuestion(previous.question)) !== (yield* encodeQuestion(question))
      ) {
        return yield* new CoordinationError({ reason: "conflict" });
      }
      return previous;
    }
    if (!host.enabled) return yield* new CoordinationError({ reason: "disabled" });

    const [route] = yield* sql<{ leadThreadId: string }>`
        SELECT lead.thread_id AS leadThreadId FROM chief_coordination_enrollments AS enrolled
        JOIN projection_projects AS project ON project.project_id = enrolled.project_id
        JOIN project_leads AS binding ON binding.project_id = project.project_id
        JOIN orchestration_v2_projection_threads AS lead ON lead.thread_id = binding.lead_thread_id
        WHERE enrolled.project_id = ${projectId} AND enrolled.enabled = 1
          AND project.deleted_at IS NULL AND binding.state = 'bound'
          AND lead.project_id = project.project_id
          AND lead.archived_at IS NULL AND lead.deleted_at IS NULL
          AND json_extract(lead.payload_json, '$.linkOrigin') IS NULL
          AND (lead.thread_id = ${origin.threadId} OR EXISTS (
            SELECT 1 FROM project_lead_workers AS worker
            WHERE worker.thread_id = ${origin.threadId} AND worker.project_id = ${projectId}
              AND worker.launched_by_thread_id = lead.thread_id
          ))
      `;
    const [chief] = yield* activeChief;
    if (route === undefined || chief === undefined) {
      return yield* new CoordinationError({ reason: "routing-unavailable" });
    }
    const [outstanding] = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM chief_coordination_questions
        WHERE chief_thread_id = ${chief.threadId} AND acknowledged_at_ms IS NULL
      `;
    if ((outstanding?.count ?? 0) >= OPEN_QUESTION_LIMIT) {
      return yield* new CoordinationError({ reason: "backpressure" });
    }

    const record = yield* decodeRecord({
      ...key,
      originThreadId: origin.threadId,
      leadThreadId: route.leadThreadId,
      chiefThreadId: chief.threadId,
      projectId,
      question,
      decision: null,
      state: "open",
    });
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
        INSERT INTO chief_coordination_questions (
          origin_environment_id, request_id, project_id, origin_thread_id,
          lead_thread_id, chief_thread_id, question_json, created_at_ms
        ) VALUES (
          ${origin.environmentId}, ${requestId}, ${projectId}, ${origin.threadId},
          ${record.leadThreadId}, ${record.chiefThreadId}, ${yield* encodeQuestion(record.question)}, ${now}
        )
      `;
    yield* enqueue(record, "question-opened", record.chiefThreadId, now);
    return record;
  }, sql.withTransaction);

  const answerQuestion = Effect.fn("ChiefCoordination.answerQuestion")(function* (
    owner: { readonly subject: string },
    key: ChiefCoordinationRequestKey,
    choice: string,
  ) {
    if (owner.subject !== host.ownerSubject || key.originEnvironmentId !== host.environmentId) {
      return yield* new CoordinationError({ reason: "forbidden" });
    }
    const record = yield* requireQuestion(key);
    if (record.decision !== null) {
      if (record.decision.choice !== choice) {
        return yield* new CoordinationError({ reason: "conflict" });
      }
      return record;
    }
    if (!record.question.choices.includes(choice)) {
      return yield* new CoordinationError({ reason: "invalid-choice" });
    }

    const decision = {
      choice,
      decidedBy: { kind: "user", subject: owner.subject },
    } satisfies ChiefCoordinationDecision;
    const answered = { ...record, decision, state: "answered" } satisfies ChiefCoordinationRecord;
    yield* sql`
        UPDATE chief_coordination_questions SET decision_json = ${yield* encodeDecision(decision)}
        WHERE origin_environment_id = ${key.originEnvironmentId} AND request_id = ${key.requestId}
      `;
    yield* enqueue(
      answered,
      "question-answered",
      record.originThreadId,
      yield* Clock.currentTimeMillis,
    );
    return answered;
  }, sql.withTransaction);

  const acknowledgeAnswer = Effect.fn("ChiefCoordination.acknowledgeAnswer")(function* (
    origin: AuthenticatedOrigin,
    key: ChiefCoordinationRequestKey,
  ) {
    if (
      origin.environmentId !== host.environmentId ||
      origin.environmentId !== key.originEnvironmentId
    ) {
      return yield* new CoordinationError({ reason: "forbidden" });
    }
    const record = yield* requireQuestion(key);
    if (record.originThreadId !== origin.threadId) {
      return yield* new CoordinationError({ reason: "forbidden" });
    }
    if (record.decision === null) return yield* new CoordinationError({ reason: "conflict" });
    if (record.state === "resolved") return record;
    const now = yield* Clock.currentTimeMillis;
    const resolved = { ...record, state: "resolved" } satisfies ChiefCoordinationRecord;
    yield* sql`
        UPDATE chief_coordination_questions SET acknowledged_at_ms = ${now}
        WHERE origin_environment_id = ${key.originEnvironmentId} AND request_id = ${key.requestId}
      `;
    yield* enqueue(resolved, "question-resolved", record.chiefThreadId, now);
    return resolved;
  }, sql.withTransaction);

  return { submitQuestion, answerQuestion, acknowledgeAnswer };
});

export class ChiefCoordination extends Context.Service<
  ChiefCoordination,
  Effect.Success<ReturnType<typeof make>>
>()("t3/chiefCoordination/ChiefCoordination") {}

export const layer = (host: HostConfiguration) => Layer.effect(ChiefCoordination, make(host));

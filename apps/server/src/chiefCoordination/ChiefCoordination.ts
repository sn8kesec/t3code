import {
  ChiefCoordinationDecision,
  ChiefCoordinationQuestion,
  ChiefCoordinationRecord,
  ChiefCoordinationRpcError,
  type ChiefCoordinationRequestKey,
  type ChiefQuestionEnrollmentInput,
  type ChiefQuestionEnrollmentUpdate,
  type EnvironmentId,
  type OrchestrationV2RuntimeRequest,
  type ThreadId,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SupervisorReports from "./SupervisorReports.ts";
import * as SupervisorRoute from "./SupervisorRoute.ts";

const OPEN_QUESTION_LIMIT = 200;
const CARD_PAGE_LIMIT = 20;
export const CHIEF_ANSWER_MAX_ATTEMPTS = 5;
/** The longest a card waits for Supervisor, so a silent Supervisor cannot hide a decision. */
const CARD_HOLD_MS = 10 * 60 * 1000;

interface HostConfiguration {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  readonly ownerSubject: string;
}

interface AuthenticatedOrigin {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

class CoordinationError extends Schema.TaggedError<
  CoordinationError,
  { readonly brand: unique symbol }
>()("CoordinationError", {
  reason: Schema.Literals([
    "disabled",
    "forbidden",
    "remote-origin",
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
  readonly dismissed_at_ms: number | null;
  readonly delivery_blocked: number;
}

const make = Effect.fn("ChiefCoordination.make")(function* (host: HostConfiguration) {
  const sql = yield* SqlClient.SqlClient;
  const routes = yield* SupervisorRoute.SupervisorRoute;
  const reports = yield* SupervisorReports.SupervisorReports;
  const changes = yield* PubSub.sliding<void>(1);
  const notifyCommit = sql.afterCommit(PubSub.publish(changes, undefined).pipe(Effect.asVoid));

  const readQuestion = Effect.fn("ChiefCoordination.readQuestion")(function* (
    key: ChiefCoordinationRequestKey,
  ) {
    const [row] = yield* sql<QuestionRow>`
      SELECT ${questionColumns}
      FROM chief_coordination_questions
      WHERE origin_environment_id = ${key.originEnvironmentId} AND request_id = ${key.requestId}
    `;
    return row === undefined ? null : yield* decodeRow(key, row);
  });

  const questionColumns = sql`
      project_id, origin_thread_id, lead_thread_id, chief_thread_id,
        question_json, decision_json, acknowledged_at_ms, dismissed_at_ms,
        EXISTS (
          SELECT 1 FROM chief_coordination_outbox AS outbox
          WHERE outbox.origin_environment_id = chief_coordination_questions.origin_environment_id
            AND outbox.request_id = chief_coordination_questions.request_id
            AND outbox.kind = 'question-answered' AND outbox.delivered_at_ms IS NULL
            AND outbox.attempts >= ${CHIEF_ANSWER_MAX_ATTEMPTS}
        ) AS delivery_blocked
  `;

  const decodeRow = Effect.fn("ChiefCoordination.decodeRow")(function* (
    key: ChiefCoordinationRequestKey,
    row: QuestionRow,
  ) {
    const decision = row.decision_json === null ? null : yield* decodeDecision(row.decision_json);
    return yield* decodeRecord({
      ...key,
      projectId: row.project_id,
      originThreadId: row.origin_thread_id,
      leadThreadId: row.lead_thread_id,
      chiefThreadId: row.chief_thread_id,
      question: yield* decodeQuestion(row.question_json),
      decision,
      deliveryBlocked: row.delivery_blocked === 1,
      state:
        row.dismissed_at_ms !== null
          ? "dismissed"
          : row.acknowledged_at_ms !== null
            ? "resolved"
            : decision === null
              ? "open"
              : "answered",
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

  const questionEnrollment = Effect.fn("ChiefCoordination.questionEnrollment")(function* (
    owner: { readonly subject: string },
    input: typeof ChiefQuestionEnrollmentInput.Type,
  ) {
    if (owner.subject !== host.ownerSubject || input.environmentId !== host.environmentId) {
      return yield* new CoordinationError({ reason: "forbidden" });
    }
    const [project] = yield* sql<{ readonly enrolled: number; readonly canEnroll: number }>`
      SELECT COALESCE(enrollment.questions_enabled, enrollment.enabled, 0) AS enrolled,
        project.archived_at IS NULL AND EXISTS (
          SELECT 1 FROM project_leads AS binding
          JOIN orchestration_v2_projection_threads AS lead ON lead.thread_id = binding.lead_thread_id
          WHERE binding.project_id = project.project_id AND binding.state = 'bound'
            AND lead.project_id = project.project_id AND lead.archived_at IS NULL AND lead.deleted_at IS NULL
            AND json_extract(lead.payload_json, '$.linkOrigin') IS NULL
        ) AND EXISTS (${activeChief}) AS canEnroll
      FROM projection_projects AS project
      LEFT JOIN chief_coordination_enrollments AS enrollment ON enrollment.project_id = project.project_id
      WHERE project.project_id = ${input.projectId} AND project.deleted_at IS NULL
    `;
    if (project === undefined) return yield* new CoordinationError({ reason: "not-found" });
    return { enrolled: project.enrolled === 1, canEnroll: host.enabled && project.canEnroll === 1 };
  });

  const setQuestionEnrollment = Effect.fn("ChiefCoordination.setQuestionEnrollment")(function* (
    owner: { readonly subject: string },
    input: typeof ChiefQuestionEnrollmentUpdate.Type,
  ) {
    const current = yield* questionEnrollment(owner, input);
    if (input.enrolled && !current.canEnroll) {
      return yield* new CoordinationError({
        reason: host.enabled ? "routing-unavailable" : "disabled",
      });
    }
    if (input.enrolled === current.enrolled) return current;
    yield* sql`
      INSERT INTO chief_coordination_enrollments (project_id, enabled, questions_enabled)
      VALUES (${input.projectId}, 0, ${input.enrolled ? 1 : 0})
      ON CONFLICT (project_id) DO UPDATE SET questions_enabled = excluded.questions_enabled
    `;
    return { ...current, enrolled: input.enrolled };
  }, sql.withTransaction);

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
    // Before anything is stored or held: the hold and its report are keyed by this host.
    if (origin.environmentId !== host.environmentId) {
      return yield* new CoordinationError({ reason: "remote-origin" });
    }
    const { projectId, requestId, ...question } = yield* decodeQuestionInput(input);
    if (
      (question.recommendation !== null && !question.choices.includes(question.recommendation)) ||
      (question.runtimeQuestion !== undefined &&
        (question.runtimeQuestion.values.length !== question.choices.length ||
          new Set(question.runtimeQuestion.values).size !== question.choices.length ||
          question.runtimeQuestion.values.some((value) => value.trim().length === 0))) ||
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
        WHERE enrolled.project_id = ${projectId} AND COALESCE(enrolled.questions_enabled, enrolled.enabled) = 1
          AND project.deleted_at IS NULL AND project.archived_at IS NULL AND binding.state = 'bound'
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
        WHERE chief_thread_id = ${chief.threadId} AND origin_environment_id = ${host.environmentId} AND acknowledged_at_ms IS NULL AND dismissed_at_ms IS NULL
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
      deliveryBlocked: false,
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
    const supervision = yield* routes.status(projectId);
    if (
      supervision.mode === "live" &&
      supervision.health === "healthy" &&
      supervision.leadThreadId === record.leadThreadId
    ) {
      yield* sql`
        UPDATE chief_coordination_questions SET held_until_ms = ${now + CARD_HOLD_MS}
        WHERE origin_environment_id = ${host.environmentId} AND request_id = ${requestId}
      `;
      yield* reports.queueQuestion({
        requestId,
        projectId,
        leadThreadId: record.leadThreadId,
        text: record.question.question,
      });
    }
    yield* notifyCommit;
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
    if (record.state === "dismissed") return yield* new CoordinationError({ reason: "not-found" });
    if (record.decision !== null) {
      if (record.decision.choice !== choice) {
        return yield* new CoordinationError({ reason: "conflict" });
      }
      return record;
    }
    if (record.question.runtimeQuestion !== undefined) {
      const [pending] = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_runtime_requests
        WHERE runtime_request_id = ${record.requestId} AND thread_id = ${record.originThreadId}
          AND kind = 'user_input' AND status = 'pending'
      `;
      if (pending === undefined) return yield* new CoordinationError({ reason: "not-found" });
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
    yield* notifyCommit;
    return answered;
  }, sql.withTransaction);

  // The decision is settled, so Supervisor has nothing left to take in or escalate.
  const closeQuestionReport = Effect.fn("ChiefCoordination.closeQuestionReport")(function* (
    requestId: string,
    now: number,
  ) {
    yield* sql`
      UPDATE chief_coordination_outbox SET closed_at_ms = ${now},
        cancelled_at_ms = CASE WHEN delivered_at_ms IS NULL THEN ${now} ELSE cancelled_at_ms END
      WHERE origin_environment_id = ${host.environmentId} AND request_id = ${`question:${requestId}`}
        AND kind = 'report-supervisor' AND closed_at_ms IS NULL
    `;
  });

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
    if (record.state === "resolved" || record.state === "dismissed") return record;
    const now = yield* Clock.currentTimeMillis;
    const resolved = { ...record, state: "resolved" } satisfies ChiefCoordinationRecord;
    yield* sql`
        UPDATE chief_coordination_questions SET acknowledged_at_ms = ${now}
        WHERE origin_environment_id = ${key.originEnvironmentId} AND request_id = ${key.requestId}
      `;
    yield* sql`
      UPDATE chief_coordination_outbox SET delivered_at_ms = ${now}
      WHERE origin_environment_id = ${key.originEnvironmentId} AND request_id = ${key.requestId}
        AND destination_key = ${origin.threadId} AND kind = 'question-answered'
    `;
    yield* enqueue(resolved, "question-resolved", record.chiefThreadId, now);
    yield* closeQuestionReport(key.requestId, now);
    yield* notifyCommit;
    return resolved;
  }, sql.withTransaction);

  // The origin request already holds this answer, so there is nothing left to deliver.
  const recordRuntimeAnswer = Effect.fn("ChiefCoordination.recordRuntimeAnswer")(function* (
    requestId: string,
    value: string,
    answeredByAgent: OrchestrationV2RuntimeRequest["answeredByAgent"],
  ) {
    const key = { originEnvironmentId: host.environmentId, requestId };
    const record = yield* requireQuestion(key);
    if (record.state === "resolved" || record.state === "dismissed") return;
    const index = record.question.runtimeQuestion?.values.indexOf(value) ?? -1;
    const linked = answeredByAgent?.linkedSender;
    const decision = {
      choice: record.question.choices[index] ?? value.slice(0, 2000),
      // A client's session is not stored on the request, so no user identity is claimed.
      decidedBy:
        answeredByAgent === undefined
          ? { kind: "user", subject: "thread-response" }
          : {
              kind: "agent",
              subject:
                answeredByAgent.senderThreadId ??
                (linked === undefined ? "agent" : `${linked.environmentId}:${linked.threadId}`),
            },
    } satisfies ChiefCoordinationDecision;
    const answered = { ...record, decision, state: "answered" } satisfies ChiefCoordinationRecord;
    yield* sql`
      UPDATE chief_coordination_questions SET decision_json = ${yield* encodeDecision(decision)}
      WHERE origin_environment_id = ${key.originEnvironmentId} AND request_id = ${requestId}
    `;
    if (record.decision === null) {
      yield* enqueue(
        answered,
        "question-answered",
        record.originThreadId,
        yield* Clock.currentTimeMillis,
      );
    } else {
      yield* sql`
        UPDATE chief_coordination_outbox SET payload_json = ${yield* encodeRecord(answered)}
        WHERE origin_environment_id = ${key.originEnvironmentId} AND request_id = ${requestId}
          AND kind = 'question-answered'
      `;
    }
    yield* acknowledgeAnswer(
      { environmentId: host.environmentId, threadId: record.originThreadId },
      key,
    );
  }, sql.withTransaction);

  const listCards = Effect.fn("ChiefCoordination.listCards")(function* (
    owner: { readonly subject: string },
    threadId: ThreadId,
  ) {
    if (owner.subject !== host.ownerSubject) {
      return yield* new CoordinationError({ reason: "forbidden" });
    }
    const rows = yield* sql<QuestionRow & { request_id: string }>`
      SELECT request_id, ${questionColumns} FROM chief_coordination_questions
      WHERE origin_environment_id = ${host.environmentId} AND chief_thread_id = ${threadId}
        AND acknowledged_at_ms IS NULL AND dismissed_at_ms IS NULL AND held_until_ms IS NULL
      ORDER BY created_at_ms ASC, request_id ASC
      LIMIT ${CARD_PAGE_LIMIT}
    `.pipe(NodeSqliteClient.readOnly);
    return yield* Effect.forEach(rows, (row) =>
      decodeRow({ originEnvironmentId: host.environmentId, requestId: row.request_id }, row),
    );
  });

  const cards = (owner: { readonly subject: string }, threadId: ThreadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const load = listCards(owner, threadId);
        return Stream.concat(
          Stream.fromEffect(load),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => load)),
        );
      }),
    );

  const retryAnswer = Effect.fn("ChiefCoordination.retryAnswer")(function* (
    rowId: number,
    attempts: number,
    retryAt: number,
  ) {
    yield* sql`
        UPDATE chief_coordination_outbox
        SET attempts = MIN(attempts + 1, ${CHIEF_ANSWER_MAX_ATTEMPTS}), available_at_ms = ${retryAt}
        WHERE rowid = ${rowId} AND kind = 'question-answered' AND origin_environment_id = ${host.environmentId}
          AND delivered_at_ms IS NULL AND cancelled_at_ms IS NULL AND attempts = ${attempts}
      `;
    if (attempts + 1 === CHIEF_ANSWER_MAX_ATTEMPTS) yield* notifyCommit;
  }, sql.withTransaction);

  const dismiss = Effect.fn("ChiefCoordination.dismiss")(function* (
    requestId: string,
    originThreadId: ThreadId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql`
      UPDATE chief_coordination_questions SET dismissed_at_ms = ${now}
      WHERE origin_environment_id = ${host.environmentId} AND request_id = ${requestId}
        AND origin_thread_id = ${originThreadId}
        AND acknowledged_at_ms IS NULL AND dismissed_at_ms IS NULL
      RETURNING request_id
    `;
    if (rows.length === 0) return;
    yield* sql`
      UPDATE chief_coordination_outbox SET cancelled_at_ms = ${now}
      WHERE origin_environment_id = ${host.environmentId} AND request_id = ${requestId}
        AND kind LIKE 'question-%' AND delivered_at_ms IS NULL
    `;
    yield* closeQuestionReport(requestId, now);
    yield* notifyCommit;
  }, sql.withTransaction);

  /** Open cards still waiting for Supervisor. */
  const heldCards = sql<{ requestId: string; projectId: string; heldUntilMs: number }>`
    SELECT request_id AS requestId, project_id AS projectId, held_until_ms AS heldUntilMs
    FROM chief_coordination_questions
    WHERE origin_environment_id = ${host.environmentId} AND held_until_ms IS NOT NULL
      AND acknowledged_at_ms IS NULL AND dismissed_at_ms IS NULL
  `.pipe(NodeSqliteClient.readOnly);

  const release = Effect.fn("ChiefCoordination.release")(function* (requestId: string) {
    const rows = yield* sql`
      UPDATE chief_coordination_questions SET held_until_ms = NULL
      WHERE origin_environment_id = ${host.environmentId} AND request_id = ${requestId}
        AND held_until_ms IS NOT NULL
      RETURNING request_id
    `;
    if (rows.length > 0) yield* notifyCommit;
  }, sql.withTransaction);

  const hasOutstandingCards = sql`
    SELECT 1 FROM chief_coordination_questions
    WHERE origin_environment_id = ${host.environmentId}
      AND acknowledged_at_ms IS NULL AND dismissed_at_ms IS NULL AND held_until_ms IS NULL
    LIMIT 1
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.length > 0),
  );

  return {
    submitQuestion,
    answerQuestion,
    acknowledgeAnswer,
    recordRuntimeAnswer,
    cards,
    retryAnswer,
    dismiss,
    heldCards,
    release,
    hasOutstandingCards,
    questionEnrollment,
    setQuestionEnrollment,
  };
});

export class ChiefCoordination extends Context.Service<
  ChiefCoordination,
  Effect.Success<ReturnType<typeof make>>
>()("t3/chiefCoordination/ChiefCoordination") {}

export const layer = (host: HostConfiguration) => Layer.effect(ChiefCoordination, make(host));

export const layerHost = Layer.unwrap(
  Effect.gen(function* () {
    const { chiefCoordination } = yield* FeatureFlags.FeatureFlags;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    return layer({
      environmentId: yield* environment.getEnvironmentId,
      enabled: chiefCoordination,
      ownerSubject: "desktop-bootstrap",
    });
  }),
);

const isCoordinationError = Schema.is(CoordinationError);

export const toRpcError = (error: unknown) =>
  new ChiefCoordinationRpcError({
    reason:
      isCoordinationError(error) &&
      (error.reason === "forbidden" ||
        error.reason === "disabled" ||
        error.reason === "invalid-choice" ||
        error.reason === "not-found" ||
        error.reason === "conflict")
        ? error.reason
        : "unavailable",
  });

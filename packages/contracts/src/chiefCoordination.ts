import * as Schema from "effect/Schema";

import { EnvironmentId, ProjectId, ThreadId } from "./baseSchemas.ts";

const QuestionText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000));
const ChoiceLabel = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120));
// Runtime request IDs include escaped provider, turn and native request identities.
export const ChiefCoordinationRequestIdLimit = 2048;
const RequestId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(ChiefCoordinationRequestIdLimit),
);

export const ChiefCoordinationRequestKey = Schema.Struct({
  originEnvironmentId: EnvironmentId,
  requestId: RequestId,
});
export type ChiefCoordinationRequestKey = typeof ChiefCoordinationRequestKey.Type;

const questionFields = {
  question: QuestionText,
  recommendation: Schema.NullOr(ChoiceLabel),
  consequence: QuestionText,
  waitingOnAnswer: QuestionText,
  choices: Schema.Array(ChoiceLabel).check(Schema.isMinLength(2), Schema.isMaxLength(5)),
  runtimeQuestion: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
      values: Schema.Array(Schema.String.check(Schema.isMaxLength(512))).check(
        Schema.isMinLength(2),
        Schema.isMaxLength(5),
      ),
    }),
  ),
};

export const ChiefCoordinationQuestion = Schema.Struct({
  requestId: RequestId,
  projectId: ProjectId,
  ...questionFields,
});
export type ChiefCoordinationQuestion = typeof ChiefCoordinationQuestion.Type;

export const ChiefCoordinationDecision = Schema.Struct({
  // A listed label, or the text typed when the origin question was answered outside the card.
  choice: QuestionText,
  decidedBy: Schema.Struct({
    kind: Schema.Literals(["user", "agent"]),
    subject: Schema.String,
  }),
});
export type ChiefCoordinationDecision = typeof ChiefCoordinationDecision.Type;

export const ChiefCoordinationRecord = Schema.Struct({
  ...ChiefCoordinationRequestKey.fields,
  projectId: ProjectId,
  originThreadId: ThreadId,
  leadThreadId: ThreadId,
  chiefThreadId: ThreadId,
  question: Schema.Struct(questionFields),
  decision: Schema.NullOr(ChiefCoordinationDecision),
  state: Schema.Literals(["open", "answered", "resolved", "dismissed"]),
  deliveryBlocked: Schema.optionalKey(Schema.Boolean),
});
export type ChiefCoordinationRecord = typeof ChiefCoordinationRecord.Type;

export const ChiefQuestionEnrollmentInput = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
});
export const ChiefQuestionEnrollmentUpdate = Schema.Struct({
  ...ChiefQuestionEnrollmentInput.fields,
  enrolled: Schema.Boolean,
});
export const ChiefQuestionEnrollment = Schema.Struct({
  enrolled: Schema.Boolean,
  canEnroll: Schema.Boolean,
});

export const ChiefCoordinationCardInput = Schema.Struct({ threadId: ThreadId });
export const ChiefCoordinationAnswerInput = Schema.Struct({
  ...ChiefCoordinationRequestKey.fields,
  choice: ChoiceLabel,
});
export const ChiefCoordinationCards = Schema.Array(ChiefCoordinationRecord);

export class ChiefCoordinationRpcError extends Schema.TaggedError<
  ChiefCoordinationRpcError,
  { readonly brand: unique symbol }
>()("ChiefCoordinationRpcError", {
  reason: Schema.Literals([
    "forbidden",
    "disabled",
    "invalid-choice",
    "not-found",
    "conflict",
    "unavailable",
  ]),
}) {}

import { useAtomValue } from "@effect/atom-react";
import type { ChiefCoordinationRecord, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

export function ChiefCoordinationCards({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const hasScope = useAtomValue(
    serverEnvironment.answerChiefQuestion.permissionAtom(environmentId),
  );
  const { data: inbox } = useEnvironmentQuery(
    hasScope ? serverEnvironment.chiefInboxStatus({ environmentId, input: {} }) : null,
  );
  const { data: cards } = useEnvironmentQuery(
    inbox?.canDesignate === true
      ? serverEnvironment.chiefCoordinationCards({ environmentId, input: { threadId } })
      : null,
  );

  if (!cards || cards.length === 0) return null;
  return (
    <div className="mx-auto max-h-[34%] w-full max-w-3xl shrink-0 space-y-2 overflow-auto px-3 py-2">
      {cards.map((card) => (
        <ChiefQuestionCard key={card.requestId} card={card} environmentId={environmentId} />
      ))}
    </div>
  );
}

function ChiefQuestionCard({
  card,
  environmentId,
}: {
  readonly card: ChiefCoordinationRecord;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const answerQuestion = useAtomCommand(serverEnvironment.answerChiefQuestion);
  const [pending, setPending] = useState(false);

  const answer = (choice: string) => {
    if (pending) return;
    setPending(true);
    void answerQuestion({
      environmentId,
      input: { originEnvironmentId: card.originEnvironmentId, requestId: card.requestId, choice },
    }).finally(() => setPending(false));
  };

  return (
    <article className="space-y-2 rounded-lg border bg-card p-3 text-sm text-card-foreground">
      <blockquote className="space-y-1 break-words border-l-2 border-border pl-3">
        <p className="whitespace-pre-wrap font-medium">{card.question.question}</p>
        <p className="whitespace-pre-wrap text-muted-foreground">{card.question.consequence}</p>
        <p className="whitespace-pre-wrap text-muted-foreground">{card.question.waitingOnAnswer}</p>
      </blockquote>
      {card.decision ? (
        <p role="status" className="text-muted-foreground">
          {card.decision.choice} · {card.deliveryBlocked === true ? gt("Failed") : gt("Waiting")}
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {card.question.choices.map((choice) => {
            const recommended = choice === card.question.recommendation;
            return (
              <Button
                key={choice}
                size="sm"
                variant={recommended ? "default" : "outline"}
                disabled={pending}
                onClick={() => void answer(choice)}
              >
                {choice}
                {recommended ? (
                  <span className="text-xs opacity-70">{gt("Recommended")}</span>
                ) : null}
              </Button>
            );
          })}
        </div>
      )}
    </article>
  );
}

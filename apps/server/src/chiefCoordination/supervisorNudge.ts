import { CommandId, MessageId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { CurrentSupervisorNudge } from "../orchestration-v2/ProjectLeads.ts";
import { SupervisorNudgeAdmission } from "./SupervisorInterventions.ts";

/** Delivers a reminder as an ordinary message to the Lead, with the reservation's checks inside its commit. */
export const layerAdmission = Layer.effect(
  SupervisorNudgeAdmission,
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;

    return SupervisorNudgeAdmission.of({
      admit: Effect.fn("SupervisorNudgeAdmission.admit")(function* ({ reservation, text, guard }) {
        const commandId = CommandId.make(`server:supervisor-nudge:${reservation.interventionId}`);
        yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId,
            messageId: MessageId.make(commandId),
            threadId: reservation.leadThreadId,
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            // No sender thread, so the Lead reads that T3 Code sent this, not the user.
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.provideService(CurrentSupervisorNudge, { commandId, guard }),
            // The reservation and the receipt say what happened.
            Effect.catch((cause) =>
              Effect.logInfo("The Supervisor reminder was not delivered", { cause }),
            ),
          );
        const [receipt] = yield* sql<{ status: string }>`
          SELECT status FROM orchestration_command_receipts WHERE command_id = ${commandId}
        `;
        return receipt?.status === "rejected" ? "rejected" : "done";
      }),
    });
  }),
);

import { type ChiefInboxError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { SupervisorReports } from "../../../chiefCoordination/SupervisorReports.ts";
import { SupervisorRoute } from "../../../chiefCoordination/SupervisorRoute.ts";
import { ChiefInbox } from "../../../chiefInbox/ChiefInbox.ts";
import { threadLinkFor } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ChiefInboxToolkit } from "./tools.ts";

const toMcpFailure = (error: ChiefInboxError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "invalid-sender" || error.reason === "not-chief"
        ? "capability_denied"
        : error.reason === "unavailable"
          ? "orchestration_error"
          : "invalid_request",
    message: error.message,
  });

const unavailable = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const handlers = {
  t3_chief_inbox_post: McpToolAccess.chiefInbox(({ text }, scope) =>
    SupervisorReports.use((reports) => reports.postToChief(scope.thread.threadId, text)).pipe(
      Effect.as({}),
      Effect.mapError((error) =>
        error._tag === "ChiefInboxError"
          ? toMcpFailure(error)
          : unavailable("The Chief inbox is unavailable."),
      ),
    ),
  ),
  t3_project_report: McpToolAccess.chiefInbox((input, scope) =>
    // A native subagent shares the Lead's thread but is not the Lead.
    scope.thread.subagent === true
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only the project's Lead thread itself can report, not its subagents.",
          }),
        )
      : SupervisorReports.use((reports) => reports.submit(scope.thread.threadId, input)).pipe(
          Effect.mapError((error) =>
            error._tag === "ChiefInboxError"
              ? toMcpFailure(error)
              : error._tag === "ProjectReportError"
                ? new OrchestratorMcpFailure({
                    code: error.reason === "forbidden" ? "capability_denied" : "invalid_request",
                    message: error.message,
                  })
                : unavailable(
                    "The report could not be saved. Retry with the same clientRequestId.",
                  ),
          ),
        ),
  ),
  t3_chief_inbox_read: McpToolAccess.chiefInbox((input, scope) =>
    ChiefInbox.use((inbox) =>
      inbox.read(scope.thread.threadId, input, (senderId) => threadLinkFor(scope, senderId)),
    ).pipe(Effect.mapError(toMcpFailure)),
  ),
  t3_project_route: McpToolAccess.chiefInbox((_input, scope) =>
    SupervisorRoute.use((service) => service.viewFor(scope.thread.threadId)).pipe(
      Effect.map((routes) => ({ routes })),
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code:
              error._tag === "SupervisorRouteError" ? "capability_denied" : "orchestration_error",
            message:
              error._tag === "SupervisorRouteError"
                ? error.message
                : "Project routes could not be read.",
          }),
      ),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof ChiefInboxToolkit.tools>;

export const layer = McpToolAccess.toLayer(ChiefInboxToolkit, handlers);

import {
  type AuthSessionId,
  SUPERVISOR_PEER_INTERVENTION_ROUTE,
  SUPERVISOR_ROUTE,
  SupervisorPeerInterventionRequest,
  SupervisorRequest,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SupervisorInterventions from "./SupervisorInterventions.ts";
import * as SupervisorOperations from "./SupervisorOperations.ts";
import type { SupervisorRouteError } from "./SupervisorRoute.ts";

const MAX_BODY_BYTES = 4096;
const NO_STORE = { "cache-control": "no-store" };

const refuse = (status: number, reason: string) =>
  HttpServerResponse.jsonUnsafe({ reason }, { status, headers: NO_STORE });

/** Authenticates the Supervisor session and decodes one closed request. */
const supervisorRoute = <A, I, E, R>(
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  path: `/${string}`,
  schema: Schema.Codec<A, I>,
  handle: (
    input: A,
    principal: AuthSessionId,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return HttpRouter.add(
    "POST",
    path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.headers.origin !== undefined) return refuse(403, "origin_not_allowed");
      const session = yield* auth.authenticateSupervisor(request).pipe(Effect.option);
      if (session._tag === "None") return refuse(401, "unauthorized");
      if (Number(request.headers["content-length"] ?? "0") > MAX_BODY_BYTES) {
        return refuse(413, "request_too_large");
      }
      const input = yield* request.json.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
        Effect.flatMap(decode),
        Effect.option,
      );
      if (input._tag === "None") return refuse(400, "invalid_request");
      return yield* handle(input.value, session.value.sessionId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Supervisor request failed", { cause }).pipe(
            Effect.as(refuse(503, "unavailable")),
          ),
        ),
      );
    }),
  );
};

const json = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE });

const operationStatus: Record<SupervisorOperations.SupervisorOperationError["reason"], number> = {
  disabled: 403,
  forbidden: 403,
  "invalid-request": 400,
  "not-found": 404,
  "not-live": 409,
  "not-shadow": 409,
  "not-accepted": 409,
  closed: 409,
  cancelled: 409,
  "nudge-pending": 409,
};

const routeStatus: Record<SupervisorRouteError["reason"], number> = {
  disabled: 409,
  forbidden: 403,
  "project-unavailable": 404,
  "lead-unavailable": 409,
  "principal-unavailable": 409,
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const interventions = yield* SupervisorInterventions.SupervisorInterventions;
    const operations = yield* SupervisorOperations.SupervisorOperations;

    const intervention = supervisorRoute(
      auth,
      SUPERVISOR_PEER_INTERVENTION_ROUTE,
      SupervisorPeerInterventionRequest,
      ({ operation, reservation, aboutReportId }, principal) =>
        (operation === "stage"
          ? interventions.stage(reservation, principal, aboutReportId)
          : operation === "accept"
            ? interventions.accept(reservation, principal)
            : interventions.cancelExpired(reservation, principal)
        ).pipe(
          Effect.map(json),
          Effect.catchTags({
            SupervisorInterventionError: ({ reason }) =>
              Effect.succeed(
                refuse(
                  reason === "forbidden" || reason === "wrong-host" || reason === "disabled"
                    ? 403
                    : reason === "admission-unavailable"
                      ? 503
                      : 409,
                  reason,
                ),
              ),
          }),
        ),
    );

    const perform = Effect.fnUntraced(function* (
      input: SupervisorRequest,
      principal: AuthSessionId,
    ) {
      switch (input.operation) {
        case "sweep":
          return yield* operations.sweep(principal, input.waitSeconds);
        case "accept":
          return yield* operations.accept(principal, input.reportId);
        case "close":
          return yield* operations.close(principal, input.reportId);
        case "escalate":
          return yield* operations.escalate(principal, input);
        case "propose-nudge":
          return yield* operations.proposeNudge(principal, input.projectId, input.reason);
        case "evidence":
          return yield* operations.evidence(principal, input.projectId);
        case "route":
          return yield* operations.route(principal, input.projectId);
      }
    });
    const supervisor = supervisorRoute(
      auth,
      SUPERVISOR_ROUTE,
      SupervisorRequest,
      (input, principal) =>
        perform(input, principal).pipe(
          Effect.map(json),
          Effect.catchTags({
            SupervisorRouteError: ({ reason }) =>
              Effect.succeed(refuse(routeStatus[reason], reason)),
            SupervisorOperationError: ({ reason, state }) =>
              Effect.succeed(
                HttpServerResponse.jsonUnsafe(
                  { reason, ...(state === undefined ? {} : { state }) },
                  { status: operationStatus[reason], headers: NO_STORE },
                ),
              ),
          }),
        ),
    );

    return Layer.merge(intervention, supervisor);
  }),
);

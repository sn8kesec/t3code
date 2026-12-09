import {
  SUPERVISOR_PEER_INTERVENTION_ROUTE,
  SupervisorPeerInterventionRequest,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SupervisorInterventions from "./SupervisorInterventions.ts";

const decodeRequest = Schema.decodeUnknownEffect(SupervisorPeerInterventionRequest);
const MAX_BODY_BYTES = 4096;
const NO_STORE = { "cache-control": "no-store" };

const refuse = (status: number, reason: string) =>
  HttpServerResponse.jsonUnsafe({ reason }, { status, headers: NO_STORE });

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const settings = yield* ServerSettings.ServerSettingsService;
    const service = yield* SupervisorInterventions.SupervisorInterventions;
    return HttpRouter.add(
      "POST",
      SUPERVISOR_PEER_INTERVENTION_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.origin !== undefined) return refuse(403, "origin_not_allowed");
        const session = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
        if (session._tag === "None") return refuse(401, "unauthorized");
        if (
          !session.value.peerLink ||
          (session.value.access !== "auto" && session.value.access !== "full-access")
        ) {
          return refuse(403, "forbidden");
        }
        const allowed = yield* settings.getSettings.pipe(
          Effect.map((current) => current.linkedEnvironmentsEnabled),
          Effect.orElseSucceed(() => false),
        );
        if (!allowed) return refuse(403, "linked_environments_off");
        if (Number(request.headers["content-length"] ?? "0") > MAX_BODY_BYTES) {
          return refuse(413, "request_too_large");
        }
        const input = yield* request.json.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
          Effect.flatMap(decodeRequest),
          Effect.option,
        );
        if (input._tag === "None") return refuse(400, "invalid_request");
        const { operation, reservation } = input.value;
        const apply =
          operation === "stage"
            ? service.stage
            : operation === "accept"
              ? service.accept
              : service.cancelExpired;
        return yield* apply(reservation, session.value.sessionId).pipe(
          Effect.map((status) => HttpServerResponse.jsonUnsafe(status, { headers: NO_STORE })),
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
          Effect.catch((cause) =>
            Effect.logWarning("Supervisor intervention storage failed", { cause }).pipe(
              Effect.as(refuse(503, "unavailable")),
            ),
          ),
        );
      }),
    );
  }),
);

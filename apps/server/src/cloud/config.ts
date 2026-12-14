import { AgentActivityFilter, ThreadId } from "@t3tools/contracts";
import {
  RelayManagedEndpointOrigin,
  RelayManagedEndpointRuntimeConfig,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

export const CLOUD_MINT_PUBLIC_KEY = "cloud-mint-ed25519-public-key";
export const CLOUD_ENDPOINT_RUNTIME_CONFIG = "cloud-endpoint-runtime-config";
export const CLOUD_ENDPOINT_CONFIRMED_ORIGIN = "cloud-endpoint-confirmed-origin";
export const CLOUD_LINKED_USER_ID = "cloud-linked-user-id";
export const RELAY_URL_SECRET = "cloud-relay-url";
export const RELAY_ISSUER_SECRET = "cloud-relay-issuer";
export const RELAY_ENVIRONMENT_CREDENTIAL_SECRET = "cloud-relay-environment-credential";
export const PUBLISH_AGENT_ACTIVITY_SECRET = "cloud-publish-agent-activity";
// Unlink keeps both, so relinking never widens a restricted host or forgets rows to clear.
export const AGENT_ACTIVITY_FILTER_SECRET = "cloud-agent-activity-filter";
export const AGENT_ACTIVITY_PUBLISHED_THREADS_SECRET = "cloud-agent-activity-published-threads";
export const HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET = "cloud-hold-webhooks-while-offline";
export const CLOUD_LINK_REVOKED = "cloud-link-revoked";

export const encodeEndpointRuntimeConfigJson = Schema.encodeEffect(
  Schema.fromJsonString(RelayManagedEndpointRuntimeConfig),
);

export const decodeRuntimeConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(RelayManagedEndpointRuntimeConfig),
);

export const ManagedEndpointConfirmedOrigin = Schema.Struct({
  config: RelayManagedEndpointRuntimeConfig,
  origin: RelayManagedEndpointOrigin,
});

export const encodeConfirmedOriginJson = Schema.encodeEffect(
  Schema.fromJsonString(ManagedEndpointConfirmedOrigin),
);

export const decodeConfirmedOrigin = Schema.decodeUnknownOption(
  Schema.fromJsonString(ManagedEndpointConfirmedOrigin),
);

const StoredAgentActivityFilter = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), filter: AgentActivityFilter }),
);
const decodeStoredAgentActivityFilter = Schema.decodeUnknownOption(StoredAgentActivityFilter);
const encodeStoredAgentActivityFilterJson = Schema.encodeSync(StoredAgentActivityFilter);
export const encodeStoredAgentActivityFilter = (filter: AgentActivityFilter): Uint8Array =>
  new TextEncoder().encode(encodeStoredAgentActivityFilterJson({ version: 1, filter }));

const AGENT_ACTIVITY_FILTER_ALL: AgentActivityFilter = { mode: "all" };
const AGENT_ACTIVITY_FILTER_NONE: AgentActivityFilter = { mode: "none" };

/** Only a legacy host without the secret publishes everything; a bad value publishes nothing. */
export function decodeAgentActivityFilter(stored: Option.Option<Uint8Array>): AgentActivityFilter {
  if (Option.isNone(stored)) return AGENT_ACTIVITY_FILTER_ALL;
  return Option.match(decodeStoredAgentActivityFilter(new TextDecoder().decode(stored.value)), {
    onNone: () => AGENT_ACTIVITY_FILTER_NONE,
    onSome: (value) => value.filter,
  });
}

export const readAgentActivityFilter = (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
): Effect.Effect<AgentActivityFilter> =>
  secrets.get(AGENT_ACTIVITY_FILTER_SECRET).pipe(
    Effect.map(decodeAgentActivityFilter),
    Effect.orElseSucceed(() => AGENT_ACTIVITY_FILTER_NONE),
  );

export function agentActivityFilterIncludes(
  filter: AgentActivityFilter,
  environmentId: string,
  threadId: ThreadId,
): boolean {
  switch (filter.mode) {
    case "all":
      return true;
    case "none":
      return false;
    case "selected":
      return filter.threads.some(
        (thread) => thread.environmentId === environmentId && thread.threadId === threadId,
      );
  }
}

/** The filter that publishes only what both publish, so a fallback never widens either. */
export function narrowestAgentActivityFilter(
  a: AgentActivityFilter,
  b: AgentActivityFilter,
): AgentActivityFilter {
  if (a.mode === "none" || b.mode === "none") return AGENT_ACTIVITY_FILTER_NONE;
  if (a.mode === "all") return b;
  if (b.mode === "all") return a;
  return {
    mode: "selected",
    threads: a.threads.filter((thread) =>
      b.threads.some(
        (other) =>
          other.environmentId === thread.environmentId && other.threadId === thread.threadId,
      ),
    ),
  };
}

export function describeAgentActivityFilter(filter: AgentActivityFilter): string {
  switch (filter.mode) {
    case "all":
      return "all threads";
    case "none":
      return "none";
    case "selected":
      return `selected threads (${filter.threads.length})`;
  }
}

const StoredPublishedThreads = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), threadIds: Schema.Array(ThreadId) }),
);
export const decodeStoredPublishedThreads = Schema.decodeUnknownOption(StoredPublishedThreads);
const encodeStoredPublishedThreadsJson = Schema.encodeSync(StoredPublishedThreads);
export const encodeStoredPublishedThreads = (threadIds: Iterable<ThreadId>): Uint8Array =>
  new TextEncoder().encode(
    encodeStoredPublishedThreadsJson({ version: 1, threadIds: [...threadIds] }),
  );

export function isAgentActivityPublishingEnabledValue(value: string | null): boolean {
  return value === "true";
}

/**
 * Mirrors the per-publish gate in AgentAwarenessRelay, so the descriptor
    capability never advertises publishing that the publisher would skip.
 */
export const readAgentActivityPublishingActive: (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) => Effect.Effect<boolean> = Effect.fn("config.readAgentActivityPublishingActive")(
  function* (secrets: ServerSecretStore.ServerSecretStore["Service"]) {
    const readSecretString = (name: string) =>
      secrets
        .get(name)
        .pipe(
          Effect.map((bytes) =>
            Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : null,
          ),
        );
    const [enabled, url, environmentCredential] = yield* Effect.all([
      readSecretString(PUBLISH_AGENT_ACTIVITY_SECRET),
      readSecretString(RELAY_URL_SECRET),
      readSecretString(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
    ]);
    // Match the publisher, which treats empty strings as unconfigured.
    return (
      isAgentActivityPublishingEnabledValue(enabled) &&
      url !== null &&
      url !== "" &&
      environmentCredential !== null &&
      environmentCredential !== ""
    );
  },
  Effect.orElseSucceed(() => false),
);

const readSecretString = (name: string) =>
  ServerSecretStore.ServerSecretStore.pipe(
    Effect.flatMap((secrets) => secrets.get(name)),
    Effect.map((bytes) =>
      Option.isSome(bytes) && bytes.value.length > 0 ? new TextDecoder().decode(bytes.value) : null,
    ),
    Effect.orElseSucceed(() => null),
  );

export const readRelayConnection = Effect.all([
  readSecretString(RELAY_URL_SECRET),
  readSecretString(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
]).pipe(
  Effect.map(([url, environmentCredential]) =>
    url && environmentCredential ? { url, environmentCredential } : null,
  ),
);

export const readHoldWebhooksWhileOffline = readSecretString(
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
).pipe(Effect.map((value) => value === "true"));

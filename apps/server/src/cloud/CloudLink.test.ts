// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { type AgentActivityFilter, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { RELAY_MINT_REQUEST_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpClient, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as EnvironmentKeys from "./environmentKeys.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import {
  AGENT_ACTIVITY_FILTER_SECRET,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";

const encode = (value: string) => new TextEncoder().encode(value);

const cloudMintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

const withService = <A, E>(
  options: {
    readonly failHoldWrite?: boolean;
    readonly failActivityWrite?: boolean;
    readonly relayFails?: boolean;
    readonly failActivityRead?: boolean;
    readonly failHoldRead?: boolean;
    readonly failFilterWrite?: boolean;
    /** Fails the nth filter or switch write after the hold write fails, counting from 1. */
    readonly failRollbackWrite?: number;
    readonly validateActivityFilter?: AgentAwarenessRelay.AgentAwarenessRelay["Service"]["validateActivityFilter"];
    readonly holdFirstRelayCall?: {
      readonly started: () => void;
      readonly released: Promise<void>;
    };
  },
  body: (input: {
    readonly preferences: { readonly update: CloudLink.CloudLink["Service"]["updatePreferences"] };
    readonly mintCredential: CloudLink.CloudLink["Service"]["mintCredential"];
    readonly link: CloudLink.CloudLink["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly writes: Array<string>;
    /** The stored switch and filter after every successful write. */
    readonly history: Array<{ readonly publish: string | null; readonly filter: string | null }>;
    readonly catchUps: { count: number };
    readonly relayCalls: Array<boolean>;
    readonly connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    >;
  }) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>([
      [RELAY_URL_SECRET, encode("https://relay.test")],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential")],
      [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, encode("false")],
      [PUBLISH_AGENT_ACTIVITY_SECRET, encode("false")],
      [CLOUD_MINT_PUBLIC_KEY, encode(cloudMintKeys.publicKey)],
      [CLOUD_LINKED_USER_ID, encode("cloud-user-1")],
    ]);
    const relayCalls: Array<boolean> = [];
    const writes: Array<string> = [];
    const history: Array<{ readonly publish: string | null; readonly filter: string | null }> = [];
    let rollbackWrites: number | null = null;
    const record = (name: string) => {
      writes.push(name);
      const read = (key: string) => {
        const bytes = stored.get(key);
        return bytes === undefined ? null : decode(bytes);
      };
      history.push({
        publish: read(PUBLISH_AGENT_ACTIVITY_SECRET),
        filter: read(AGENT_ACTIVITY_FILTER_SECRET),
      });
    };
    const failsDuringRollback = (name: string) => {
      if (name === HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET && options.failHoldWrite) rollbackWrites = 0;
      if (
        rollbackWrites === null ||
        (name !== PUBLISH_AGENT_ACTIVITY_SECRET && name !== AGENT_ACTIVITY_FILTER_SECRET)
      ) {
        return false;
      }
      rollbackWrites += 1;
      return rollbackWrites === options.failRollbackWrite;
    };
    const persistFailure = (name: string) =>
      Effect.fail(
        new ServerSecretStore.SecretStorePersistError({
          resource: name,
          cause: new Error("read-only"),
        }),
      );
    const catchUps = { count: 0 };
    const connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    > = [];
    const fetch: typeof globalThis.fetch = Object.assign(
      (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body)) as { holdWebhooksWhileOffline: boolean };
        relayCalls.push(payload.holdWebhooksWhileOffline);
        if (relayCalls.length === 1 && options.holdFirstRelayCall) {
          options.holdFirstRelayCall.started();
          return options.holdFirstRelayCall.released.then(() => Response.json(payload));
        }
        return options.relayFails
          ? Promise.resolve(new Response("unavailable", { status: 503 }))
          : Promise.resolve(Response.json(payload));
      },
      { preconnect: () => {} },
    );
    const layerDependencies = Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest(),
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) =>
          (options.failActivityRead && name === PUBLISH_AGENT_ACTIVITY_SECRET) ||
          (options.failHoldRead && name === HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)
            ? Effect.fail(
                new ServerSecretStore.SecretStoreReadError({
                  resource: name,
                  cause: new Error("busy"),
                }),
              )
            : Effect.succeed(Option.fromNullishOr(stored.get(name))),
        set: (name, value) =>
          (options.failHoldWrite && name === HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET) ||
          (options.failActivityWrite && name === PUBLISH_AGENT_ACTIVITY_SECRET) ||
          (options.failFilterWrite && name === AGENT_ACTIVITY_FILTER_SECRET) ||
          failsDuringRollback(name)
            ? persistFailure(name)
            : Effect.sync(() => {
                stored.set(name, value);
                record(name);
              }),
        create: (name, value) => Effect.sync(() => void stored.set(name, value)),
        remove: (name) =>
          failsDuringRollback(name)
            ? persistFailure(name)
            : Effect.sync(() => {
                stored.delete(name);
                record(name);
              }),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
      }),
      Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({
        requestCatchUp: () => Effect.sync(() => void (catchUps.count += 1)),
        validateActivityFilter: options.validateActivityFilter ?? Effect.succeed,
      }),
      Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
        withLinkStateLock: (effect) => effect,
        applyConfig: () => Effect.succeed({ status: "disabled" }),
      }),
      ManagedPolicy.layerTest(),
      Layer.mock(ConnectReachability.ConnectReachability)({
        latest: Effect.succeedNone,
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        issueConnectCredential: (input) =>
          Effect.sync(() => {
            connectCredentialRequests.push(input);
            return { credential: "pairing-credential", expiresAt: DateTime.makeUnsafe(120_000) };
          }),
      }),
      Layer.mock(CliTokenManager.CloudCliTokenManager)({}),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      }),
      Layer.mock(ServerConfig.ServerConfig)({} as ServerConfig.ServerConfig["Service"]),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unused")),
      ),
      NodeServices.layer,
      NodePlatformCrypto.layer,
    );
    return yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      return yield* body({
        preferences: { update: link.updatePreferences },
        mintCredential: link.mintCredential,
        link,
        stored,
        writes,
        history,
        catchUps,
        relayCalls,
        connectCredentialRequests,
      });
    }).pipe(
      Effect.provide(
        CloudLink.layer.pipe(
          // The mocked secret store cannot create a key pair, and no test reads the signature.
          Layer.provide(
            Layer.mock(EnvironmentKeys.EnvironmentSigningKey)({
              publicKey: "",
              sign: () => Effect.succeed("environment-signed-proof"),
            }),
          ),
          Layer.provide(layerDependencies),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  });

const decode = (value: Uint8Array | undefined) =>
  value === undefined ? undefined : new TextDecoder().decode(value);
const chiefOnly = {
  mode: "selected" as const,
  threads: [
    { environmentId: EnvironmentId.make("environment-1"), threadId: ThreadId.make("chief") },
  ],
};

it.effect("saves the activity filter before the publish switch and then catches up", () =>
  withService({}, ({ preferences, stored, writes, catchUps }) =>
    Effect.gen(function* () {
      const state = yield* preferences.update({
        publishAgentActivity: true,
        agentActivityFilter: chiefOnly,
      });
      assert.deepEqual(writes, [AGENT_ACTIVITY_FILTER_SECRET, PUBLISH_AGENT_ACTIVITY_SECRET]);
      assert.deepEqual(state.agentActivityFilter, chiefOnly);
      assert.equal(decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "true");
      assert.equal(catchUps.count, 1);

      // A filter-only save leaves the switch alone.
      yield* preferences.update({ agentActivityFilter: { mode: "none" } });
      assert.equal(decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "true");
      assert.deepEqual((yield* preferences.update({})).agentActivityFilter, { mode: "none" });
    }),
  ),
);

it.effect("writes neither the filter nor the switch when the filter is invalid", () =>
  withService(
    {
      validateActivityFilter: () =>
        Effect.fail(
          new AgentAwarenessRelay.AgentActivityFilterInvalidError({
            threadId: "chief",
            reason: "archived",
          }),
        ),
    },
    ({ preferences, stored, writes, catchUps }) =>
      Effect.gen(function* () {
        const error = yield* preferences
          .update({ publishAgentActivity: true, agentActivityFilter: chiefOnly })
          .pipe(Effect.flip);
        assert.equal(error._tag, "AgentActivityFilterInvalidError");
        assert.deepEqual(writes, []);
        assert.isFalse(stored.has(AGENT_ACTIVITY_FILTER_SECRET));
        assert.equal(decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
        assert.equal(catchUps.count, 0);
      }),
  ),
);

it.effect("leaves the switch off when the filter cannot be saved", () =>
  withService({ failFilterWrite: true }, ({ preferences, stored, writes, catchUps }) =>
    Effect.gen(function* () {
      const error = yield* preferences
        .update({ publishAgentActivity: true, agentActivityFilter: chiefOnly })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "CloudLinkInternalError",
        operation: "persist-preferences",
      });
      assert.deepEqual(writes, []);
      assert.equal(decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
      assert.equal(catchUps.count, 0);
    }),
  ),
);

it.effect("keeps a restricted filter through unlink, and reads a corrupt one as none", () =>
  withService({}, ({ preferences, link, stored }) =>
    Effect.gen(function* () {
      assert.deepEqual((yield* link.linkState()).agentActivityFilter, { mode: "all" });
      yield* preferences.update({ publishAgentActivity: true, agentActivityFilter: chiefOnly });
      yield* link.unlink();
      assert.isFalse(stored.has(PUBLISH_AGENT_ACTIVITY_SECRET));
      assert.deepEqual((yield* link.linkState()).agentActivityFilter, chiefOnly);

      stored.set(AGENT_ACTIVITY_FILTER_SECRET, encode("{not json"));
      assert.deepEqual((yield* link.linkState()).agentActivityFilter, { mode: "none" });
    }),
  ),
);

const threadUniverse = ["chief", "worker"];
const publishedThreads = (state: {
  readonly publish: string | null;
  readonly filter: string | null;
}): ReadonlyArray<string> => {
  if (state.publish !== "true") return [];
  const filter =
    state.filter === null
      ? ({ mode: "all" } as const)
      : (JSON.parse(state.filter) as { filter: AgentActivityFilter }).filter;
  if (filter.mode === "all") return threadUniverse;
  if (filter.mode === "none") return [];
  return filter.threads.map((thread) => thread.threadId);
};

const rollbackDirections = [
  {
    direction: "off to on",
    previous: { publish: false, filter: { mode: "all" } as AgentActivityFilter },
    requested: { publish: true, filter: chiefOnly as AgentActivityFilter },
  },
  {
    direction: "on to off",
    previous: { publish: true, filter: chiefOnly as AgentActivityFilter },
    requested: { publish: false, filter: { mode: "all" } as AgentActivityFilter },
  },
];

it.effect.each(
  rollbackDirections.flatMap((direction) =>
    [undefined, 1, 2, 3].map((failRollbackWrite) => ({
      ...direction,
      failRollbackWrite,
      step: failRollbackWrite ?? "none",
    })),
  ),
)(
  "never publishes beyond both settings when a save from $direction fails (failing rollback write: $step)",
  ({ previous, requested, failRollbackWrite }) =>
    withService(
      { failHoldWrite: true, ...(failRollbackWrite === undefined ? {} : { failRollbackWrite }) },
      ({ preferences, link, history }) =>
        Effect.gen(function* () {
          yield* preferences.update({
            publishAgentActivity: previous.publish,
            agentActivityFilter: previous.filter,
          });
          history.length = 0;
          const allowedBefore = publishedThreads({
            publish: String(previous.publish),
            filter: JSON.stringify({ version: 1, filter: previous.filter }),
          });
          const allowedAfter = publishedThreads({
            publish: String(requested.publish),
            filter: JSON.stringify({ version: 1, filter: requested.filter }),
          });
          yield* preferences
            .update({
              publishAgentActivity: requested.publish,
              holdWebhooksWhileOffline: true,
              agentActivityFilter: requested.filter,
            })
            .pipe(Effect.flip);
          assert.isNotEmpty(history);
          for (const state of history) {
            const published = publishedThreads(state);
            assert.isTrue(
              published.every((id) => allowedBefore.includes(id)) ||
                published.every((id) => allowedAfter.includes(id)),
              `published ${published.join(",")} from ${JSON.stringify(state)}`,
            );
          }
          if (failRollbackWrite === undefined) {
            const state = yield* link.linkState();
            assert.equal(state.publishAgentActivity, previous.publish);
            assert.deepEqual(state.agentActivityFilter, previous.filter);
          }
        }),
    ),
);

it.effect("tells the relay before saving the hold setting locally", () =>
  withService({}, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      yield* preferences.update({ publishAgentActivity: true, holdWebhooksWhileOffline: true });
      assert.deepEqual(relayCalls, [true]);
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "true",
      );
    }),
  ),
);

it.effect("puts the relay back when the local save fails", () =>
  withService({ failHoldWrite: true }, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      const error = yield* preferences
        .update({
          publishAgentActivity: true,
          holdWebhooksWhileOffline: true,
          agentActivityFilter: chiefOnly,
        })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "CloudLinkInternalError",
        operation: "persist-preferences",
      });
      assert.isFalse(stored.has(AGENT_ACTIVITY_FILTER_SECRET));
      assert.deepEqual(relayCalls, [true, false]);
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  ),
);

it.effect("leaves the relay untouched when the activity setting can't be saved", () =>
  withService({ failActivityWrite: true }, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      const error = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "CloudLinkInternalError",
        operation: "persist-preferences",
      });
      assert.deepEqual(relayCalls, []);
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  ),
);

it.effect("keeps both settings unchanged when the relay refuses the hold change", () =>
  withService({ relayFails: true }, ({ preferences, stored }) =>
    Effect.gen(function* () {
      yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  ),
);

it.effect("two overlapping updates are applied one after the other", () => {
  let release!: () => void;
  let started!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const firstAtRelay = new Promise<void>((resolve) => {
    started = resolve;
  });
  return withService({ holdFirstRelayCall: { started, released } }, ({ preferences, stored }) =>
    Effect.gen(function* () {
      const first = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => firstAtRelay);
      const second = yield* preferences
        .update({ publishAgentActivity: false, holdWebhooksWhileOffline: false })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "true");
      release();
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  );
});

it.effect("an update the client walks away from still finishes", () => {
  let release!: () => void;
  let started!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const atRelay = new Promise<void>((resolve) => {
    started = resolve;
  });
  return withService({ holdFirstRelayCall: { started, released } }, ({ preferences, stored }) =>
    Effect.gen(function* () {
      const update = yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => atRelay);
      const interrupted = yield* Fiber.interrupt(update).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      release();
      yield* Fiber.join(interrupted);
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "true");
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "true",
      );
    }),
  );
});

it.effect("mints a T3 Connect credential under the host's device approval setting", () =>
  withService({}, ({ mintCredential, connectCredentialRequests, stored }) =>
    Effect.gen(function* () {
      const before = new Set(stored.keys());
      const proof = yield* signRelayJwt({
        privateKey: cloudMintKeys.privateKey,
        typ: RELAY_MINT_REQUEST_TYP,
        payload: {
          iss: "https://relay.test",
          aud: "t3-env:environment-1",
          sub: "cloud-user-1",
          // Longer than a file name can be, and not one: the marker is named by a digest.
          jti: "../mint-jti-1".padEnd(300, "x"),
          iat: 0,
          exp: 60,
          environmentId: "environment-1",
          clientProofKeyThumbprint: "client-jkt",
          cnf: { jkt: "client-jkt" },
          nonce: "mint-nonce-1",
          scope: ["environment:connect"],
        },
      }).pipe(Effect.provide(NodePlatformCrypto.layerSignature));
      yield* mintCredential({ proof });
      assert.deepEqual(connectCredentialRequests, [
        { proofKeyThumbprint: "client-jkt", requireApproval: false },
      ]);
      const markers = [...stored.keys()].filter((name) => !before.has(name)).toSorted();
      assert.lengthOf(markers, 2);
      assert.match(markers[0]!, /^cloud-mint-jti-[0-9a-f]{64}$/);
      assert.match(markers[1]!, /^cloud-mint-nonce-[0-9a-f]{64}$/);
    }),
  ),
);

it.effect("unlinks on startup and refuses to link when the policy turns Connect off", () =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>([
      [CLOUD_LINKED_USER_ID, encode("user-1")],
      [RELAY_URL_SECRET, encode("https://relay.test")],
    ]);
    const appliedConfigs: Array<unknown> = [];
    const layerDependencies = Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest(),
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
        set: (name, value) => Effect.sync(() => void stored.set(name, value)),
        remove: (name) => Effect.sync(() => void stored.delete(name)),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({}),
      Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
        withLinkStateLock: (effect) => effect,
        applyConfig: (config) =>
          Effect.sync(() => {
            appliedConfigs.push(config);
            return { status: "disabled" as const };
          }),
      }),
      ManagedPolicy.layerTest({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { connect: false },
      }),
      Layer.mock(ConnectReachability.ConnectReachability)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(CliTokenManager.CloudCliTokenManager)({}),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      }),
      Layer.mock(ServerConfig.ServerConfig)({} as ServerConfig.ServerConfig["Service"]),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unused")),
      ),
      NodeServices.layer,
      NodePlatformCrypto.layer,
    );
    yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      assert.isFalse(stored.has(CLOUD_LINKED_USER_ID));
      assert.deepEqual(appliedConfigs, [null]);

      const applyError = yield* link.applyRelayConfig({} as never).pipe(Effect.flip);
      const mintError = yield* link.mintCredential({} as never).pipe(Effect.flip);
      assert.equal(applyError.message, "Example Corp's policy does not allow T3 Connect.");
      assert.equal(mintError._tag, "ManagedPolicyRefusedError");
    }).pipe(
      Effect.provide(
        CloudLink.layer.pipe(
          // These tests never sign proofs; the mocked secret store cannot create a key pair.
          Layer.provide(Layer.mock(EnvironmentKeys.EnvironmentSigningKey)({ publicKey: "" })),
          Layer.provide(layerDependencies),
        ),
      ),
    );
  }),
);

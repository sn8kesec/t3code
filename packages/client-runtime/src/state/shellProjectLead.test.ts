import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationProjectShell,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { Atom, AtomRegistry } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { projectKey } from "./entities.ts";
import {
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  createProjectLeadAtom,
  makeEnvironmentShellState,
  projectLeadFromShellState,
} from "./shell.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import { v2Project, v2ShellSnapshot } from "./orchestrationV2TestFixtures.ts";

const NOW = 1_800_000_000_000;
const CACHED_SEQUENCE = 7;
const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-lead"),
  label: "Lead environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};
const lead = (id: string, revision = 1) => ({ threadId: ThreadId.make(id), revision });
const UNKNOWN = { _tag: "Unknown" };
const NONE = { _tag: "None" };
const leadOf = (id: string) => ({ _tag: "Lead", threadId: ThreadId.make(id) });
const withLead = (value: OrchestrationProjectShell["lead"]): OrchestrationProjectShell => ({
  ...v2Project,
  lead: value,
});
const shellWith = (
  snapshotSequence: number,
  project: OrchestrationProjectShell,
): OrchestrationV2ShellSnapshot => ({ ...v2ShellSnapshot, snapshotSequence, projects: [project] });

function session(client: WsRpcProtocolClient): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.succeed({
      shellResumeCompletionMarker: true,
      environment: { serverVersion: "1.0.0" },
    } as never),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

/** A shell resumed from a recent cache whose project held `cachedLead`. */
const makeShell = Effect.fn("test.makeProjectLeadShell")(function* (
  cachedLead: OrchestrationProjectShell["lead"],
  httpSnapshot: OrchestrationV2ShellSnapshot,
) {
  yield* TestClock.setTime(NOW);
  const subscriptions = yield* Queue.unbounded<{
    readonly input: unknown;
    readonly events: Queue.Queue<OrchestrationV2ShellStreamItem, RpcClientError.RpcClientError>;
  }>();
  const httpLoads = yield* Ref.make(0);
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<
            OrchestrationV2ShellStreamItem,
            RpcClientError.RpcClientError
          >();
          yield* Queue.offer(subscriptions, { input, events });
          return Stream.fromQueue(events);
        }),
      ),
  } as unknown as WsRpcProtocolClient;
  const activeSession = yield* SubscriptionRef.make(Option.some(session(client)));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: activeSession,
    prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () =>
      Effect.succeedSome({
        ...shellWith(CACHED_SEQUENCE, withLead(cachedLead)),
        origin: {
          serverVersion: "1.0.0",
          databaseMigration: null,
          omitIdleSubagents: false,
          omitOlderSettled: false,
          snapshotAt: NOW - 60_000,
        },
      }),
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  const shellState = yield* makeEnvironmentShellState().pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(Persistence.EnvironmentCacheStore, cache),
    Effect.provideService(
      ShellSnapshotLoader.ShellSnapshotLoader,
      ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () =>
          Ref.update(httpLoads, (count) => count + 1).pipe(
            Effect.as(Option.some({ ...httpSnapshot, projectIdentities: "identities" })),
          ),
      }),
    ),
  );
  const leadAt = (sequence: number) =>
    SubscriptionRef.changes(shellState).pipe(
      Stream.filter((state) =>
        Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === sequence),
      ),
      Stream.runHead,
      Effect.map((state) => projectLeadFromShellState(Option.getOrThrow(state), v2Project.id)),
    );
  const liveLead = SubscriptionRef.changes(shellState).pipe(
    Stream.filter((state) => state.status === "live"),
    Stream.runHead,
    Effect.map((state) => projectLeadFromShellState(Option.getOrThrow(state), v2Project.id)),
  );
  return {
    shellState,
    subscriptions,
    httpLoads,
    leadAt,
    liveLead,
    current: SubscriptionRef.get(shellState).pipe(
      Effect.map((state) => projectLeadFromShellState(state, v2Project.id)),
    ),
    reconnect: SubscriptionRef.set(activeSession, Option.some(session(client))),
  };
});

describe("project Lead signal", () => {
  it.effect("is unknown from the cache, then follows replay and live updates", () =>
    Effect.gen(function* () {
      const h = yield* makeShell(lead("cached-lead"), v2ShellSnapshot);
      // A value seen on an earlier connection is not trusted.
      expect(yield* h.current).toEqual(UNKNOWN);

      const resume = yield* Queue.take(h.subscriptions);
      expect(resume.input).toMatchObject({ afterSequence: CACHED_SEQUENCE });
      yield* Queue.offer(resume.events, {
        kind: "project.updated",
        sequence: CACHED_SEQUENCE + 1,
        project: withLead(lead("replayed-lead", 2)),
      });
      expect(yield* h.leadAt(CACHED_SEQUENCE + 1)).toEqual(UNKNOWN);
      yield* Queue.offer(resume.events, { kind: "synchronized" });
      expect(yield* h.liveLead).toEqual(leadOf("replayed-lead"));

      // A -> B while live: the client reports B, never A.
      yield* Queue.offer(resume.events, {
        kind: "project.updated",
        sequence: CACHED_SEQUENCE + 2,
        project: withLead(lead("live-lead", 3)),
      });
      expect(yield* h.leadAt(CACHED_SEQUENCE + 2)).toEqual(leadOf("live-lead"));
      yield* Queue.offer(resume.events, {
        kind: "project.updated",
        sequence: CACHED_SEQUENCE + 3,
        project: withLead(null),
      });
      expect(yield* h.leadAt(CACHED_SEQUENCE + 3)).toEqual(NONE);
      expect(yield* Ref.get(h.httpLoads)).toBe(0);
    }),
  );

  it.effect("is unknown after a reconnect until its cursor replay synchronizes", () =>
    Effect.gen(function* () {
      const h = yield* makeShell(lead("lead-a"), v2ShellSnapshot);
      const first = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(first.events, { kind: "synchronized" });
      expect(yield* h.liveLead).toEqual(leadOf("lead-a"));

      yield* h.reconnect;
      const resume = yield* Queue.take(h.subscriptions);
      expect(resume.input).toMatchObject({
        afterSequence: CACHED_SEQUENCE,
        httpSnapshotFallback: true,
      });
      expect(yield* h.current).toEqual(UNKNOWN);
      // The reassignment made while disconnected arrives through replay.
      yield* Queue.offer(resume.events, {
        kind: "project.updated",
        sequence: CACHED_SEQUENCE + 1,
        project: withLead(lead("lead-b", 2)),
      });
      expect(yield* h.leadAt(CACHED_SEQUENCE + 1)).toEqual(UNKNOWN);
      yield* Queue.offer(resume.events, { kind: "synchronized" });
      expect(yield* h.liveLead).toEqual(leadOf("lead-b"));
    }),
  );

  it.effect("is unknown while a dropped stream waits to resubscribe on the same session", () =>
    Effect.gen(function* () {
      const h = yield* makeShell(lead("lead-a"), v2ShellSnapshot);
      const first = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(first.events, { kind: "synchronized" });
      expect(yield* h.liveLead).toEqual(leadOf("lead-a"));

      // The socket stays up, so the same session retries this stream after a backoff.
      yield* Queue.fail(
        first.events,
        new RpcClientError.RpcClientError({ reason: new Socket.SocketCloseError({ code: 1006 }) }),
      );
      const dropped = yield* SubscriptionRef.changes(h.shellState).pipe(
        Stream.filter((state) => state.status !== "live"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(projectLeadFromShellState(dropped, v2Project.id)).toEqual(UNKNOWN);
      expect(yield* Queue.size(h.subscriptions)).toBe(0);

      yield* TestClock.adjust("5 seconds");
      const retry = yield* Queue.take(h.subscriptions);
      expect(retry.input).toMatchObject({ afterSequence: CACHED_SEQUENCE });
      expect(yield* h.current).toEqual(UNKNOWN);
      yield* Queue.offer(retry.events, {
        kind: "project.updated",
        sequence: CACHED_SEQUENCE + 1,
        project: withLead(lead("lead-b", 2)),
      });
      expect(yield* h.leadAt(CACHED_SEQUENCE + 1)).toEqual(UNKNOWN);
      yield* Queue.offer(retry.events, { kind: "synchronized" });
      expect(yield* h.liveLead).toEqual(leadOf("lead-b"));
      expect(yield* Ref.get(h.httpLoads)).toBe(0);
    }),
  );

  it.effect("is unknown after an HTTP snapshot fallback until the socket synchronizes", () =>
    Effect.gen(function* () {
      const httpSequence = 20;
      const h = yield* makeShell(
        lead("lead-a"),
        shellWith(httpSequence, withLead(lead("http-lead", 2))),
      );
      const resume = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(resume.events, { kind: "snapshot-required" });
      const reload = yield* Queue.take(h.subscriptions);
      expect(reload.input).toMatchObject({ afterSequence: httpSequence });
      expect(yield* Ref.get(h.httpLoads)).toBe(1);
      expect(yield* h.leadAt(httpSequence)).toEqual(UNKNOWN);
      yield* Queue.offer(reload.events, { kind: "synchronized" });
      expect(yield* h.liveLead).toEqual(leadOf("http-lead"));
    }),
  );

  it.effect("is unknown after a WebSocket snapshot fallback until it synchronizes", () =>
    Effect.gen(function* () {
      const h = yield* makeShell(lead("lead-a"), shellWith(20, withLead(lead("http-lead", 2))));
      const resume = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(resume.events, { kind: "snapshot-required" });
      // The socket cannot replay from the fresh HTTP cursor either, so it sends its own snapshot.
      const reload = yield* Queue.take(h.subscriptions);
      expect(reload.input).not.toHaveProperty("httpSnapshotFallback");
      yield* Queue.offer(reload.events, {
        kind: "snapshot",
        snapshot: shellWith(30, withLead(lead("socket-lead", 4))),
      });
      expect(yield* h.leadAt(30)).toEqual(UNKNOWN);
      yield* Queue.offer(reload.events, { kind: "synchronized" });
      expect(yield* h.liveLead).toEqual(leadOf("socket-lead"));
    }),
  );

  it("reports null for no Lead and unknown for a server without the field", () => {
    const live = (project: OrchestrationProjectShell): EnvironmentShellState => ({
      ...EMPTY_SHELL_STATE,
      status: "live",
      snapshot: Option.some(shellWith(1, project)),
    });
    expect(projectLeadFromShellState(live(withLead(null)), v2Project.id)).toEqual(NONE);
    expect(projectLeadFromShellState(live(v2Project), v2Project.id)).toEqual(UNKNOWN);
    expect(projectLeadFromShellState(EMPTY_SHELL_STATE, v2Project.id)).toEqual(UNKNOWN);
    // A thread ID cannot collide with either answer.
    for (const id of ["unknown", "None", "Unknown"]) {
      expect(projectLeadFromShellState(live(withLead(lead(id))), v2Project.id)).toEqual(leadOf(id));
    }
  });

  it("keeps the same project ID in two environments apart", () => {
    const home = EnvironmentId.make("home");
    const linked = EnvironmentId.make("linked");
    const stateWith = (value: OrchestrationProjectShell["lead"]) =>
      Atom.make<EnvironmentShellState>({
        ...EMPTY_SHELL_STATE,
        status: "live",
        snapshot: Option.some(shellWith(1, withLead(value))),
      });
    const states = new Map([
      [home, stateWith(lead("home-lead"))],
      [linked, stateWith(lead("linked-lead"))],
    ]);
    const leadAtom = createProjectLeadAtom((environmentId) => states.get(environmentId)!);
    const registry = AtomRegistry.make();
    const read = (environmentId: EnvironmentId) =>
      registry.get(leadAtom(projectKey({ environmentId, projectId: v2Project.id })));
    const homeLead = read(home);
    expect(homeLead).toEqual(leadOf("home-lead"));
    expect(read(linked)).toEqual(leadOf("linked-lead"));
    registry.set(states.get(linked)!, {
      ...registry.get(states.get(linked)!),
      snapshot: Option.some(shellWith(2, withLead(lead("replacement", 2)))),
    });
    expect(read(home)).toBe(homeLead);
    expect(read(linked)).toEqual(leadOf("replacement"));
    // A push that leaves the Lead alone keeps the same object for readers.
    const replaced = read(linked);
    registry.set(states.get(linked)!, {
      ...registry.get(states.get(linked)!),
      snapshot: Option.some(shellWith(3, withLead(lead("replacement", 2)))),
    });
    expect(read(linked)).toBe(replaced);
  });
});

import { expect, it } from "@effect/vitest";
import {
  ChiefInboxContentLabel,
  ChiefInboxReadResult,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import {
  McpInvocationContext,
  threadLinkFor,
  type McpInvocationScope,
} from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as InboxHandlers from "../mcp/toolkits/chiefInbox/handlers.ts";
import { ChiefInboxToolkit } from "../mcp/toolkits/chiefInbox/tools.ts";
import { OrchestratorMcpService } from "../mcp/OrchestratorMcpService.ts";
import { ThreadMetadataMcpService } from "../mcp/ThreadMetadataMcpService.ts";
import * as OrchestratorHandlers from "../mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ChiefInbox, layer } from "./ChiefInbox.ts";

const decodeMcpFailure = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestratorMcpFailure));
const chiefId = ThreadId.make("chief");
const leadId = ThreadId.make("lead");
const linkedId = ThreadId.make("linked");
const epoch = "2026-01-01T00:00:00.000Z";
const linkOrigin = { sessionId: "link", label: "Peer", access: "full-access" } as const;
const chiefRun = RunId.make("chief-running");

const scope = (threadId?: ThreadId): McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "chief-inbox-test",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread:
    threadId === undefined
      ? undefined
      : {
          threadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: "session",
        },
  client: undefined,
});

const setUp = Effect.gen(function* () {
  const inbox = yield* ChiefInbox;
  const sql = yield* SqlClient.SqlClient;
  for (const [id, title, runtimeMode, origin] of [
    [chiefId, "Chief", "full-access", null],
    [leadId, "Lead review", "auto", null],
    [linkedId, "Linked Lead", "auto", linkOrigin],
  ] as const) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      )
      VALUES (
        ${id}, 'project', ${title}, 'codex', ${runtimeMode}, 'default', ${epoch}, ${epoch},
        ${JSON.stringify(origin === null ? {} : { linkOrigin: origin })}
      )
    `;
  }
  return { inbox, sql };
});

const layerInbox = layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "chief-inbox-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "chief-inbox-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const call = (
  name: keyof typeof ChiefInboxToolkit.tools | "t3_thread_send",
  invocation: McpInvocationScope,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const contents = (result: { content: ReadonlyArray<{ type: string; text?: string }> }) =>
  result.content.find((part) => part.type === "text")?.text;
const readFromMcp = Schema.decodeUnknownEffect(Schema.fromJsonString(ChiefInboxReadResult));

const mcpLayer = (activeRunId: RunId | null) =>
  Layer.merge(
    McpHttpServer.toolkitRegistration(ChiefInboxToolkit, InboxHandlers.layer),
    McpHttpServer.toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(OrchestratorMcpService)({}),
          Layer.mock(ThreadMetadataMcpService)({}),
          Layer.mock(PeerForwarding)({}),
          Layer.mock(PeerLinkRequests)({}),
          Layer.mock(PeerLinks)({}),
          Layer.mock(RemoteDelegation)({}),
        ),
      ),
    ),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mock(ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed(
            id === chiefId
              ? liveThreadShell(id, { runtimeMode: "full-access", activeRunId })
              : {
                  ...liveThreadShell(id, { runtimeMode: "auto" }),
                  ...(id === linkedId ? { linkOrigin } : {}),
                },
          ),
      }),
    ),
    Layer.provideMerge(layerInbox),
  );

it.effect.each([null, chiefRun])(
  "posts to Chief with active run %s without changing either thread",
  (activeRunId) =>
    Effect.gen(function* () {
      const { inbox, sql } = yield* setUp;
      yield* inbox.designate(chiefId);
      const snapshot = sql`SELECT * FROM orchestration_v2_projection_threads ORDER BY thread_id`;
      const before = yield* snapshot;

      expect(
        (yield* call("t3_chief_inbox_post", scope(leadId), { text: "Checks passed." })).isError,
      ).not.toBe(true);
      expect(yield* Stream.runHead(inbox.status)).toMatchObject({
        value: { threadId: chiefId, unreadCount: 1 },
      });
      const directSend = yield* call("t3_thread_send", scope(leadId), {
        threadId: chiefId,
        message: "Checks passed.",
      });
      expect(directSend.isError).toBe(true);
      const refusal = yield* decodeMcpFailure(contents(directSend));
      expect(refusal.code).toBe("runtime_mode_escalation_denied");
      expect(refusal.message).toBe(
        `Thread "chief" runs in full-access/default, above this caller's auto/default limit. For linked calls, this limit is also capped by the link's approved access. This call does not create an approval request. Have the user act directly in the target thread through an authorized client.`,
      );
      expect(yield* snapshot).toEqual(before);
      expect(yield* sql`SELECT run_id FROM orchestration_v2_projection_runs`).toEqual([]);

      if (activeRunId !== null) {
        const result = yield* call("t3_chief_inbox_read", scope(chiefId), {});
        expect(result.isError).not.toBe(true);
        const batch = yield* readFromMcp(contents(result));
        expect(batch).toMatchObject({
          through: 1,
          entries: [
            {
              senderLink: threadLinkFor(scope(chiefId), leadId),
              senderTitle: "Lead review",
              contentLabel: ChiefInboxContentLabel,
              text: "Checks passed.",
            },
          ],
        });
        expect(Date.parse(batch.entries[0]!.postedAt)).not.toBeNaN();
        expect(yield* Stream.runHead(inbox.status)).toMatchObject({ value: { unreadCount: 0 } });
      }
    }).pipe(Effect.provide(mcpLayer(activeRunId))),
);

it.effect("refuses outside callers, link origins and a live thread other than Chief", () =>
  Effect.gen(function* () {
    const { inbox } = yield* setUp;
    yield* inbox.designate(chiefId);
    const external = { ...scope(), client: linkOrigin };
    const peer = { ...external, client: { ...linkOrigin, linked: true } };
    for (const invocation of [scope(), external, peer, scope(linkedId)]) {
      const result = yield* Effect.result(
        call("t3_chief_inbox_post", invocation, { text: "Refused" }),
      );
      expect(result._tag === "Failure" || result.success.isError === true).toBe(true);
    }
    const unrelated = yield* call("t3_chief_inbox_read", scope(leadId), {});
    expect(unrelated.isError).toBe(true);
    expect(contents(unrelated)).toContain("Only the designated Chief thread can read this inbox.");
    expect(yield* Stream.runHead(inbox.status)).toMatchObject({ value: { unreadCount: 0 } });
  }).pipe(Effect.provide(mcpLayer(chiefRun))),
);

const formatLink = (id: ThreadId) => threadLinkFor(scope(chiefId), id);

it.effect("checks Chief and sender eligibility when designating and posting", () =>
  Effect.gen(function* () {
    const { inbox, sql } = yield* setUp;
    expect(yield* Effect.flip(inbox.post(leadId, "No Chief"))).toMatchObject({
      reason: "no-chief",
    });
    expect(yield* Effect.flip(inbox.designate(linkedId))).toMatchObject({
      reason: "invalid-chief",
    });
    yield* inbox.designate(chiefId);
    expect(yield* Effect.flip(inbox.post(linkedId, "Linked"))).toMatchObject({
      reason: "invalid-sender",
    });
    expect(yield* Effect.flip(inbox.post(leadId, "a".repeat(8_001)))).toMatchObject({
      reason: "invalid-report",
    });
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${epoch} WHERE thread_id = ${chiefId}`;
    expect(yield* Effect.flip(inbox.post(leadId, "Archived Chief"))).toMatchObject({
      reason: "invalid-chief",
    });
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL, deleted_at = ${epoch} WHERE thread_id = ${chiefId}`;
    expect(yield* Effect.flip(inbox.post(leadId, "Deleted Chief"))).toMatchObject({
      reason: "invalid-chief",
    });
  }).pipe(Effect.provide(layerInbox)),
);

it.effect("caps concurrent posts, pages unread reads, and replays retained reports", () =>
  Effect.gen(function* () {
    const { inbox, sql } = yield* setUp;
    yield* inbox.designate(chiefId);
    const results = yield* Effect.forEach(
      Array.from({ length: 205 }, (_, index) => index),
      (index) => Effect.result(inbox.post(leadId, `Report ${index}`)),
      { concurrency: "unbounded" },
    );
    expect(results.filter((result) => result._tag === "Success")).toHaveLength(200);
    expect(
      results.flatMap((result) => (result._tag === "Failure" ? [result.failure.reason] : [])),
    ).toEqual(Array.from({ length: 5 }, () => "inbox-full"));
    const [first, second] = yield* Effect.all(
      [inbox.read(chiefId, {}, formatLink), inbox.read(chiefId, {}, formatLink)],
      { concurrency: "unbounded" },
    );
    expect(first.entries).toHaveLength(10);
    expect(second.entries).toHaveLength(10);
    expect(first.through).toBe(10);
    expect(second.through).toBe(20);
    expect(
      yield* sql`SELECT COUNT(*) AS count FROM chief_inbox_entries WHERE read_at_ms IS NULL`,
    ).toEqual([{ count: 180 }]);
    yield* TestClock.adjust("1 day");
    expect(yield* inbox.read(chiefId, { through: first.through }, formatLink)).toEqual(first);
    expect(yield* inbox.read(chiefId, { through: second.through }, formatLink)).toEqual(first);
    expect(
      yield* inbox.read(chiefId, { after: first.through, through: second.through }, formatLink),
    ).toEqual(second);
    expect(yield* inbox.read(chiefId, {}, formatLink)).toMatchObject({ through: 30 });

    yield* TestClock.adjust("6 days");
    yield* inbox.cleanExpired;
    expect(yield* inbox.read(chiefId, { through: first.through }, formatLink)).toEqual({
      entries: [],
      through: 0,
    });
    expect(yield* sql`SELECT MIN(id) AS oldest FROM chief_inbox_entries`).toEqual([{ oldest: 21 }]);
  }).pipe(Effect.provide(layerInbox)),
);

it.effect("rejects future cursors and accepts assigned cursors after expiration", () =>
  Effect.gen(function* () {
    const { inbox } = yield* setUp;
    yield* inbox.designate(chiefId);
    yield* inbox.post(leadId, "First report");
    const first = yield* inbox.read(chiefId, {}, formatLink);
    for (const cursor of [{ after: first.through + 2 }, { through: first.through + 2 }]) {
      expect(yield* Effect.flip(inbox.read(chiefId, cursor, formatLink))).toMatchObject({
        reason: "invalid-cursor",
      });
    }
    yield* TestClock.adjust("7 days");
    yield* inbox.cleanExpired;
    expect(yield* inbox.read(chiefId, { after: first.through }, formatLink)).toEqual({
      entries: [],
      through: first.through,
    });
    yield* inbox.post(leadId, "Next report");
    expect(yield* inbox.read(chiefId, { after: first.through }, formatLink)).toMatchObject({
      entries: [{ text: "Next report" }],
      through: first.through + 1,
    });
    expect(yield* inbox.read(chiefId, {}, formatLink)).toEqual({ entries: [], through: 0 });
  }).pipe(Effect.provide(layerInbox)),
);

it.effect("expires old unread reports only when their Chief is inactive", () =>
  Effect.gen(function* () {
    const { inbox, sql } = yield* setUp;
    yield* inbox.designate(leadId);
    yield* inbox.post(chiefId, "For the former Chief");
    yield* inbox.designate(chiefId);
    yield* inbox.post(leadId, "For the active Chief");
    yield* TestClock.adjust("7 days");
    yield* inbox.cleanExpired;
    expect(yield* sql`SELECT text FROM chief_inbox_entries ORDER BY id`).toEqual([
      { text: "For the active Chief" },
    ]);

    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${epoch} WHERE thread_id = ${chiefId}`;
    expect(yield* inbox.status.pipe(Stream.runHead)).toMatchObject({
      value: { threadId: null, unreadCount: 0 },
    });
    yield* inbox.cleanExpired;
    expect(yield* sql`SELECT text FROM chief_inbox_entries`).toEqual([]);
  }).pipe(Effect.provide(layerInbox)),
);

it.effect("binds authorization and reports to the designation in the transaction", () =>
  Effect.gen(function* () {
    const { inbox, sql } = yield* setUp;
    yield* inbox.designate(chiefId);
    yield* inbox.post(leadId, "For the original Chief");
    const changed = yield* Deferred.make<void>();
    const commit = yield* Deferred.make<void>();
    const replacement = yield* sql
      .withTransaction(
        inbox
          .designate(leadId)
          .pipe(
            Effect.andThen(Deferred.succeed(changed, undefined)),
            Effect.andThen(Deferred.await(commit)),
          ),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(changed);
    const oldReader = yield* Effect.flip(inbox.read(chiefId, {}, formatLink)).pipe(
      Effect.forkChild,
    );
    yield* Deferred.succeed(commit, undefined);
    yield* Fiber.join(replacement);
    expect(yield* Fiber.join(oldReader)).toMatchObject({ reason: "not-chief" });
    expect(yield* inbox.read(leadId, {}, formatLink)).toMatchObject({ entries: [] });
    yield* inbox.designate(chiefId);
    expect(yield* inbox.read(chiefId, {}, formatLink)).toMatchObject({
      entries: [{ text: "For the original Chief" }],
    });
  }).pipe(Effect.provide(layerInbox)),
);

it.effect("streams only designation and the unread count as reports arrive and are read", () =>
  Effect.gen(function* () {
    const { inbox } = yield* setUp;
    yield* inbox.designate(chiefId);
    const initial = yield* Deferred.make<void>();
    const unread = yield* Deferred.make<void>();
    const subscriber = yield* inbox.status.pipe(
      Stream.tap(({ unreadCount }) =>
        unreadCount === 0
          ? Deferred.succeed(initial, undefined)
          : Deferred.succeed(unread, undefined),
      ),
      Stream.take(3),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(initial);
    yield* inbox.post(leadId, "Checks passed");
    yield* Deferred.await(unread);
    yield* inbox.read(chiefId, {}, formatLink);
    const designation = { state: "active", threadId: chiefId, title: "Chief" };
    expect(yield* Fiber.join(subscriber)).toEqual([
      { threadId: chiefId, unreadCount: 0, designation },
      { threadId: chiefId, unreadCount: 1, designation },
      { threadId: chiefId, unreadCount: 0, designation },
    ]);
  }).pipe(Effect.provide(layerInbox)),
);

it.effect("tells a missing designation from an unavailable Chief", () =>
  Effect.gen(function* () {
    const { inbox, sql } = yield* setUp;
    const designation = inbox.status.pipe(
      Stream.runHead,
      Effect.map((head) => Option.getOrThrow(head).designation),
    );
    expect(yield* designation).toEqual({ state: "none" });
    yield* inbox.designate(chiefId);
    expect(yield* designation).toEqual({ state: "active", threadId: chiefId, title: "Chief" });

    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${epoch} WHERE thread_id = ${chiefId}`;
    expect(yield* inbox.status.pipe(Stream.runHead, Effect.map(Option.getOrThrow))).toEqual({
      threadId: null,
      unreadCount: 0,
      designation: { state: "unavailable", threadId: chiefId, reason: "archived" },
    });
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${epoch} WHERE thread_id = ${chiefId}`;
    expect(yield* designation).toEqual({
      state: "unavailable",
      threadId: chiefId,
      reason: "deleted",
    });
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${chiefId}`;
    expect(yield* designation).toEqual({
      state: "unavailable",
      threadId: chiefId,
      reason: "deleted",
    });

    yield* sql`UPDATE chief_inbox_designation SET thread_id = ${linkedId}`;
    expect(yield* designation).toEqual({
      state: "unavailable",
      threadId: linkedId,
      reason: "linked",
    });
  }).pipe(Effect.provide(layerInbox)),
);

it.effect("refresh publishes a rename or archive that wrote nothing to the inbox", () =>
  Effect.gen(function* () {
    const { inbox, sql } = yield* setUp;
    yield* inbox.designate(chiefId);
    const updates = yield* Queue.unbounded<unknown>();
    yield* inbox.status.pipe(
      Stream.runForEach(({ designation }) => Queue.offer(updates, designation)),
      Effect.forkChild,
    );
    expect(yield* Queue.take(updates)).toEqual({
      state: "active",
      threadId: chiefId,
      title: "Chief",
    });
    yield* sql`UPDATE orchestration_v2_projection_threads SET title = 'Chief of staff' WHERE thread_id = ${chiefId}`;
    yield* inbox.refresh;
    expect(yield* Queue.take(updates)).toEqual({
      state: "active",
      threadId: chiefId,
      title: "Chief of staff",
    });
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${epoch} WHERE thread_id = ${chiefId}`;
    yield* inbox.refresh;
    expect(yield* Queue.take(updates)).toEqual({
      state: "unavailable",
      threadId: chiefId,
      reason: "archived",
    });
  }).pipe(Effect.provide(layerInbox)),
);

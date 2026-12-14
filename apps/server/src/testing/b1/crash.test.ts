// @effect-diagnostics nodeBuiltinImport:off - runs the sender as a real child process so a barrier can kill it.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { B1_CRASH_ENV, B1_CRASH_EXIT_CODE, crashMarker, makeControlledClock } from "./barrier.ts";
import { makeDisposableHome, openHome } from "./home.ts";
import {
  openDeduplicatingRecipient,
  openNonDeduplicatingRecipient,
  openRecipient,
} from "./recipients.ts";
import type { RecipientKind, RecipientReply } from "./recipients.ts";
import {
  SENDER_BARRIERS,
  SENDER_CHILD_ENV,
  SENDER_CHILD_PATH,
  SENDER_DONE_LINE,
  SENDER_PROBE_PROJECT_IDS,
  SENDER_REPLY_PREFIX,
} from "./senderChild.ts";
import type { SenderChildInput } from "./senderChild.ts";

const CLOCK_START_MS = Date.parse("2026-01-01T00:00:00.000Z");

interface SenderRun {
  readonly replies: ReadonlyArray<RecipientReply>;
}

// Fails unless the child either crashed at the chosen barrier or reached its done line.
const runSender = (input: SenderChildInput, crashAt?: string) =>
  Effect.promise(
    () =>
      new Promise<{
        status: number | null;
        signal: NodeJS.Signals | null;
        error: Error | undefined;
        stdout: string;
        stderr: string;
      }>((resolve) => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          [SENDER_CHILD_ENV]: JSON.stringify(input),
        };
        delete env[B1_CRASH_ENV];
        if (crashAt !== undefined) env[B1_CRASH_ENV] = crashAt;
        const child = NodeChildProcess.spawn(process.execPath, [SENDER_CHILD_PATH], {
          env,
          timeout: 60_000,
        });
        let stdout = "";
        let stderr = "";
        let error: Error | undefined;
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
        child.on("error", (cause) => (error = cause));
        child.on("close", (status, signal) => resolve({ status, signal, error, stdout, stderr }));
      }),
  ).pipe(
    Effect.map((result): SenderRun => {
      const lines = result.stdout.split("\n");
      const detail = JSON.stringify({
        status: result.status,
        signal: result.signal,
        error: result.error?.message,
        stderr: result.stderr,
      });
      if (crashAt === undefined) {
        assert.strictEqual(result.status, 0, detail);
        assert.include(lines, SENDER_DONE_LINE, `the sender ran nothing: ${detail}`);
      } else {
        assert.strictEqual(result.status, B1_CRASH_EXIT_CODE, detail);
        assert.include(result.stderr, crashMarker(crashAt), detail);
        assert.notInclude(lines, SENDER_DONE_LINE, detail);
      }
      return {
        replies: lines
          .filter((line) => line.startsWith(SENDER_REPLY_PREFIX))
          .map((line) => JSON.parse(line.slice(SENDER_REPLY_PREFIX.length)) as RecipientReply),
      };
    }),
  );

const probeRows = (dbPath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ project_id: string }>`
      SELECT project_id FROM projection_projects WHERE project_id LIKE 'b1-probe-%'
      ORDER BY project_id
    `;
    return rows.map((row) => row.project_id);
  }).pipe(Effect.provide(openHome({ dbPath })));

it.layer(NodeServices.layer)("B1 crash barrier", (it) => {
  it.effect.each([
    { crashAt: SENDER_BARRIERS.afterFirstWrite, committed: [] },
    { crashAt: SENDER_BARRIERS.beforeCommit, committed: [] },
    { crashAt: SENDER_BARRIERS.afterCommit, committed: SENDER_PROBE_PROJECT_IDS },
  ] as const)(
    "exits at $crashAt and the reopened database shows only committed state",
    ({ crashAt, committed }) =>
      Effect.gen(function* () {
        const home = yield* makeDisposableHome("barrier", crashAt);
        yield* runSender(
          { mode: "transaction", dbPath: home.dbPath, clockMs: CLOCK_START_MS },
          crashAt,
        );
        assert.deepStrictEqual(yield* probeRows(home.dbPath), [...committed]);
      }).pipe(Effect.scoped),
  );

  it.effect("passes every barrier when no crash point is chosen", () =>
    Effect.gen(function* () {
      const home = yield* makeDisposableHome("barrier", "none");
      yield* runSender({ mode: "transaction", dbPath: home.dbPath, clockMs: CLOCK_START_MS });
      assert.deepStrictEqual(yield* probeRows(home.dbPath), [...SENDER_PROBE_PROJECT_IDS]);
    }).pipe(Effect.scoped),
  );

  it.effect("exits before or after dispatch with the recipient showing only what happened", () =>
    Effect.gen(function* () {
      const home = yield* makeDisposableHome("barrier", "dispatch");
      const deliver = {
        mode: "deliver",
        recipientsDir: home.recipientsDir,
        recipientKind: "deduplicating",
        effectIds: ["effect-1"],
        fault: "none",
      } as const;
      const before = yield* runSender(deliver, SENDER_BARRIERS.beforeDispatch);
      assert.deepStrictEqual(before.replies, []);
      assert.deepStrictEqual(openDeduplicatingRecipient(home.recipientsDir).counts(), {
        attempts: 0,
        effects: 0,
      });
      const after = yield* runSender(deliver, SENDER_BARRIERS.afterDispatch);
      assert.strictEqual(after.replies.length, 1);
      assert.deepStrictEqual(openDeduplicatingRecipient(home.recipientsDir).counts(), {
        attempts: 1,
        effects: 1,
      });
    }).pipe(Effect.scoped),
  );

  it("moves the controlled clock only forward and only when told", () => {
    const clock = makeControlledClock(CLOCK_START_MS);
    assert.strictEqual(clock.now(), CLOCK_START_MS);
    assert.strictEqual(clock.advance(30 * 24 * 60 * 60 * 1000), Date.parse("2026-01-31T00:00:00Z"));
    assert.strictEqual(clock.iso(), "2026-01-31T00:00:00.000Z");
    assert.throws(() => clock.advance(-1));
  });
});

it.layer(NodeServices.layer)("B1 fake recipients", (it) => {
  it.effect.each([
    { kind: "deduplicating", effectsAfterRetry: 1 },
    { kind: "non-deduplicating", effectsAfterRetry: 2 },
  ] as const satisfies ReadonlyArray<{ kind: RecipientKind; effectsAfterRetry: number }>)(
    "$kind: a lost reply keeps the effect across a sender restart",
    ({ kind, effectsAfterRetry }) =>
      Effect.gen(function* () {
        const home = yield* makeDisposableHome("recipient", kind);
        const deliver = (fault: "none" | "lose-reply") =>
          runSender({
            mode: "deliver",
            recipientsDir: home.recipientsDir,
            recipientKind: kind,
            effectIds: ["effect-1"],
            fault,
          });

        const lost = yield* deliver("lose-reply");
        assert.deepStrictEqual(lost.replies, [{ replied: false, fault: "lose-reply" }]);
        // A new handle reads only the recipient's own storage, as after a sender restart.
        assert.deepStrictEqual(openRecipient(home.recipientsDir, kind).counts(), {
          attempts: 1,
          effects: 1,
        });
        if (kind === "deduplicating") {
          assert.strictEqual(
            openDeduplicatingRecipient(home.recipientsDir).lookup("effect-1")?.effectId,
            "effect-1",
          );
        }

        const retry = yield* deliver("none");
        assert.strictEqual(retry.replies.length, 1);
        assert.isTrue(retry.replies[0]?.replied);
        assert.deepStrictEqual(openRecipient(home.recipientsDir, kind).counts(), {
          attempts: 2,
          effects: effectsAfterRetry,
        });
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { kind: "deduplicating", sharedIds: true, effects: 25 },
    { kind: "non-deduplicating", sharedIds: false, effects: 50 },
  ] as const satisfies ReadonlyArray<{ kind: RecipientKind; sharedIds: boolean; effects: number }>)(
    "$kind: two concurrent senders lose no attempt or effect",
    ({ kind, sharedIds, effects }) =>
      Effect.gen(function* () {
        const home = yield* makeDisposableHome("recipient", `concurrent-${kind}`);
        const ids = (sender: string) =>
          Array.from({ length: 25 }, (_, index) =>
            sharedIds ? `effect-${index}` : `effect-${sender}-${index}`,
          );
        const runs = yield* Effect.forEach(
          ["first", "second"],
          (sender) =>
            runSender({
              mode: "deliver",
              recipientsDir: home.recipientsDir,
              recipientKind: kind,
              effectIds: ids(sender),
              fault: "none",
            }),
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(
          runs.map((run) => run.replies.length),
          [25, 25],
        );
        assert.deepStrictEqual(openRecipient(home.recipientsDir, kind).counts(), {
          attempts: 50,
          effects,
        });
      }).pipe(Effect.scoped),
  );

  it.effect("a lost request records neither an attempt nor an effect", () =>
    Effect.gen(function* () {
      const home = yield* makeDisposableHome("recipient", "lose-request");
      const recipient = openNonDeduplicatingRecipient(home.recipientsDir);
      assert.deepStrictEqual(
        recipient.deliver({ effectId: "effect-1", payload: "probe" }, "lose-request"),
        { replied: false, fault: "lose-request" },
      );
      assert.deepStrictEqual(recipient.counts(), { attempts: 0, effects: 0 });
      assert.isFalse("lookup" in recipient);
    }).pipe(Effect.scoped),
  );
});

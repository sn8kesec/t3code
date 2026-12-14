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
import type { RecipientKind } from "./recipients.ts";
import {
  SENDER_BARRIERS,
  SENDER_CHILD_ENV,
  SENDER_CHILD_PATH,
  SENDER_PROBE_PROJECT_IDS,
} from "./senderChild.ts";
import type { SenderChildInput } from "./senderChild.ts";

const CLOCK_START_MS = Date.parse("2026-01-01T00:00:00.000Z");

const runSender = (input: SenderChildInput, crashAt?: string) => {
  const env: NodeJS.ProcessEnv = { ...process.env, [SENDER_CHILD_ENV]: JSON.stringify(input) };
  delete env[B1_CRASH_ENV];
  if (crashAt !== undefined) env[B1_CRASH_ENV] = crashAt;
  const result = NodeChildProcess.spawnSync(process.execPath, [SENDER_CHILD_PATH], {
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, stderr: result.stderr };
};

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
        const run = runSender(
          { mode: "transaction", dbPath: home.dbPath, clockMs: CLOCK_START_MS },
          crashAt,
        );
        assert.strictEqual(run.status, B1_CRASH_EXIT_CODE, run.stderr);
        assert.include(run.stderr, crashMarker(crashAt));
        assert.deepStrictEqual(yield* probeRows(home.dbPath), [...committed]);
      }).pipe(Effect.scoped),
  );

  it.effect("passes every barrier when no crash point is chosen", () =>
    Effect.gen(function* () {
      const home = yield* makeDisposableHome("barrier", "none");
      const run = runSender({ mode: "transaction", dbPath: home.dbPath, clockMs: CLOCK_START_MS });
      assert.strictEqual(run.status, 0, run.stderr);
      assert.notInclude(run.stderr, "b1-crash-barrier:");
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
        effectId: "effect-1",
        fault: "none",
      } as const;
      const before = runSender(deliver, SENDER_BARRIERS.beforeDispatch);
      assert.strictEqual(before.status, B1_CRASH_EXIT_CODE, before.stderr);
      assert.deepStrictEqual(openDeduplicatingRecipient(home.recipientsDir).counts(), {
        attempts: 0,
        effects: 0,
      });
      const after = runSender(deliver, SENDER_BARRIERS.afterDispatch);
      assert.strictEqual(after.status, B1_CRASH_EXIT_CODE, after.stderr);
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
            effectId: "effect-1",
            fault,
          });

        const lost = deliver("lose-reply");
        assert.strictEqual(lost.status, 0, lost.stderr);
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

        const retry = deliver("none");
        assert.strictEqual(retry.status, 0, retry.stderr);
        assert.deepStrictEqual(openRecipient(home.recipientsDir, kind).counts(), {
          attempts: 2,
          effects: effectsAfterRetry,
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

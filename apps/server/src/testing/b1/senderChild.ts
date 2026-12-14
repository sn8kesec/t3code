// @effect-diagnostics nodeBuiltinImport:off - runs as its own process and checks its own entry path.
// A stand-in sender for fixture self-tests, run as a child process so a barrier can kill it.
// It writes through today's schema only; it is not B1's sender.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { isEntrypoint } from "../../entrypoint.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { crashBarrier, makeControlledClock } from "./barrier.ts";
import { openRecipient } from "./recipients.ts";
import type { RecipientFault, RecipientKind, RecipientReply } from "./recipients.ts";

export const SENDER_CHILD_ENV = "T3_B1_SENDER";
export const SENDER_CHILD_PATH = NodeURL.fileURLToPath(import.meta.url);

export const SENDER_BARRIERS = {
  afterFirstWrite: "after-first-write",
  beforeCommit: "before-commit",
  afterCommit: "after-commit",
  beforeDispatch: "before-dispatch",
  afterDispatch: "after-dispatch",
} as const;

// Each delivery's reply as the sender saw it, then a done line; a run without it did nothing.
export const SENDER_REPLY_PREFIX = "b1-sender-reply:";
export const SENDER_DONE_LINE = "b1-sender-done";

const replyLine = (reply: RecipientReply) => `${SENDER_REPLY_PREFIX}${JSON.stringify(reply)}\n`;

export const SENDER_PROBE_PROJECT_IDS = ["b1-probe-1", "b1-probe-2"] as const;

export type SenderChildInput =
  | { readonly mode: "transaction"; readonly dbPath: string; readonly clockMs: number }
  | {
      readonly mode: "deliver";
      readonly recipientsDir: string;
      readonly recipientKind: RecipientKind;
      readonly effectIds: ReadonlyArray<string>;
      readonly fault: RecipientFault;
    };

const transaction = (dbPath: string, clockMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = makeControlledClock(clockMs).iso();
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const [index, projectId] of SENDER_PROBE_PROJECT_IDS.entries()) {
          yield* sql`
            INSERT INTO projection_projects
              (project_id, title, workspace_root, scripts_json, created_at, updated_at)
            VALUES (${projectId}, 'b1 probe', ${"/nonexistent/" + projectId}, '[]', ${at}, ${at})
          `;
          yield* Effect.sync(() =>
            crashBarrier(
              index === 0 ? SENDER_BARRIERS.afterFirstWrite : SENDER_BARRIERS.beforeCommit,
            ),
          );
        }
      }),
    );
    crashBarrier(SENDER_BARRIERS.afterCommit);
  }).pipe(Effect.provide(SqlitePersistence.layerFromPath(dbPath)));

const deliver = (input: Extract<SenderChildInput, { mode: "deliver" }>) =>
  Effect.sync(() => {
    const recipient = openRecipient(input.recipientsDir, input.recipientKind);
    for (const effectId of input.effectIds) {
      crashBarrier(SENDER_BARRIERS.beforeDispatch);
      const reply = recipient.deliver({ effectId, payload: "b1 probe" }, input.fault);
      NodeFS.writeSync(1, replyLine(reply));
      crashBarrier(SENDER_BARRIERS.afterDispatch);
    }
  });

if (
  isEntrypoint({
    moduleUrl: import.meta.url,
    entryPath: process.argv[1],
    runtimeMain: import.meta.main,
  })
) {
  const input = JSON.parse(process.env[SENDER_CHILD_ENV] ?? "null") as SenderChildInput;
  const program =
    input.mode === "transaction" ? transaction(input.dbPath, input.clockMs) : deliver(input);
  NodeRuntime.runMain(
    program.pipe(
      Effect.andThen(Effect.sync(() => NodeFS.writeSync(1, `${SENDER_DONE_LINE}\n`))),
      Effect.provide(NodeServices.layer),
    ),
  );
}

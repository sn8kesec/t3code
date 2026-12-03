import {
  ChiefInboxContentLabel,
  ChiefInboxError,
  ChiefInboxTextLimit,
  type ChiefInboxReadInput,
  type ChiefInboxReadResult,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

const UNREAD_LIMIT = 200;
const READ_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const isChiefInboxError = Schema.is(ChiefInboxError);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changes = yield* PubSub.sliding<void>(1);
  const notifyCommit = sql.afterCommit(PubSub.publish(changes, undefined).pipe(Effect.asVoid));

  const designation = Effect.map(
    sql<{ thread_id: string }>`SELECT thread_id FROM chief_inbox_designation`,
    ([row]) => (row === undefined ? null : ThreadId.make(row.thread_id)),
  );

  const localThread = Effect.fn("ChiefInbox.localThread")(function* (threadId: ThreadId) {
    const [row] = yield* sql<{ title: string }>`
      SELECT title FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId} AND archived_at IS NULL AND deleted_at IS NULL
        AND json_extract(payload_json, '$.linkOrigin') IS NULL
    `;
    return row;
  });

  const unreadCount = (threadId: ThreadId) =>
    sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM chief_inbox_entries
      WHERE chief_thread_id = ${threadId} AND read_at_ms IS NULL
    `.pipe(Effect.map(([row]) => row?.count ?? 0));

  const removeExpired = (now: number) =>
    sql`DELETE FROM chief_inbox_entries WHERE read_at_ms <= ${now - READ_RETENTION_MS}`;

  const storageError = (cause: unknown) =>
    new ChiefInboxError({
      reason: "unavailable",
      message: "The Chief inbox is unavailable.",
      cause,
    });

  const requireChief = Effect.fn("ChiefInbox.requireChief")(function* () {
    const threadId = yield* designation;
    if (threadId === null) {
      return yield* new ChiefInboxError({
        reason: "no-chief",
        message: "No Chief thread is designated.",
      });
    }
    if ((yield* localThread(threadId)) === undefined) {
      return yield* new ChiefInboxError({
        reason: "invalid-chief",
        message: "The designated Chief is no longer an unarchived local thread.",
      });
    }
    return threadId;
  });

  const designate = Effect.fn("ChiefInbox.designate")(
    function* (threadId: ThreadId | null) {
      if (threadId === null) {
        yield* sql`DELETE FROM chief_inbox_designation`;
      } else {
        if ((yield* localThread(threadId)) === undefined) {
          return yield* new ChiefInboxError({
            reason: "invalid-chief",
            message: "Select an unarchived local thread that was not started through a link.",
          });
        }
        yield* sql`
        INSERT INTO chief_inbox_designation (singleton, thread_id) VALUES (1, ${threadId})
        ON CONFLICT (singleton) DO UPDATE SET thread_id = excluded.thread_id
      `;
      }
      yield* notifyCommit;
    },
    sql.withTransaction,
    Effect.mapError((error) => (isChiefInboxError(error) ? error : storageError(error))),
  );

  const post = Effect.fn("ChiefInbox.post")(
    function* (senderId: ThreadId, text: string) {
      if (text.length > ChiefInboxTextLimit || text.trim().length === 0) {
        return yield* new ChiefInboxError({
          reason: "invalid-report",
          message: "A Chief inbox report needs between 1 and 8,000 characters of text.",
        });
      }
      const sender = yield* localThread(senderId);
      if (sender === undefined) {
        return yield* new ChiefInboxError({
          reason: "invalid-sender",
          message:
            "Only an unarchived local thread that was not started through a link can post a report.",
        });
      }
      const chiefId = yield* requireChief();
      if ((yield* unreadCount(chiefId)) >= UNREAD_LIMIT) {
        return yield* new ChiefInboxError({
          reason: "inbox-full",
          message:
            "Chief's inbox already has 200 unread reports. Chief must read reports before you can post again.",
        });
      }
      const now = yield* Clock.currentTimeMillis;
      yield* sql`
      INSERT INTO chief_inbox_entries
        (chief_thread_id, sender_thread_id, sender_title, posted_at, text)
      VALUES (${chiefId}, ${senderId}, ${sender.title}, ${DateTime.formatIso(DateTime.makeUnsafe(now))}, ${text})
    `;
      yield* notifyCommit;
    },
    sql.withTransaction,
    Effect.mapError((error) => (isChiefInboxError(error) ? error : storageError(error))),
  );

  const read = Effect.fn("ChiefInbox.read")(
    function* (
      callerId: ThreadId,
      { after = 0, through }: typeof ChiefInboxReadInput.Type,
      senderLink: (senderId: ThreadId) => string,
    ): Effect.fn.Return<typeof ChiefInboxReadResult.Type, ChiefInboxError | SqlError> {
      const chiefId = yield* requireChief();
      if (callerId !== chiefId) {
        return yield* new ChiefInboxError({
          reason: "not-chief",
          message: "Only the designated Chief thread can read this inbox.",
        });
      }
      if (through !== undefined && through < after) {
        return yield* new ChiefInboxError({
          reason: "invalid-cursor",
          message: "The through cursor must be at or after the after cursor.",
        });
      }
      const now = yield* Clock.currentTimeMillis;
      yield* removeExpired(now);
      const entries = yield* sql<{
        id: number;
        sender_thread_id: string;
        sender_title: string;
        posted_at: string;
        text: string;
        read_at_ms: number | null;
      }>`
      SELECT id, sender_thread_id, sender_title, posted_at, text, read_at_ms
      FROM chief_inbox_entries
      WHERE chief_thread_id = ${chiefId} AND id > ${after}
        ${through === undefined ? sql`` : sql`AND id <= ${through}`}
      ORDER BY id
    `;
      const batchEnd = through ?? entries.at(-1)?.id ?? after;
      if (entries.some((entry) => entry.read_at_ms === null)) {
        yield* sql`
        UPDATE chief_inbox_entries SET read_at_ms = ${now}
        WHERE chief_thread_id = ${chiefId} AND id > ${after} AND id <= ${batchEnd}
          AND read_at_ms IS NULL
      `;
        yield* notifyCommit;
      }
      return {
        through: batchEnd,
        entries: entries.map((entry) => ({
          senderLink: senderLink(ThreadId.make(entry.sender_thread_id)),
          senderTitle: entry.sender_title,
          postedAt: entry.posted_at,
          contentLabel: ChiefInboxContentLabel,
          text: entry.text,
        })),
      };
    },
    sql.withTransaction,
    Effect.mapError((error) => (isChiefInboxError(error) ? error : storageError(error))),
  );

  const readStatus = sql<{ thread_id: string; unread_count: number }>`
    SELECT designation.thread_id, (
      SELECT COUNT(*) FROM chief_inbox_entries
      WHERE chief_thread_id = designation.thread_id AND read_at_ms IS NULL
    ) AS unread_count
    FROM chief_inbox_designation designation
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map(([row]) => ({
      threadId: row === undefined ? null : ThreadId.make(row.thread_id),
      unreadCount: row?.unread_count ?? 0,
    })),
    Effect.mapError(storageError),
  );

  const status = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changes);
      return Stream.concat(
        Stream.fromEffect(readStatus),
        Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => readStatus)),
      );
    }),
  ).pipe(
    Stream.changesWith((a, b) => a.threadId === b.threadId && a.unreadCount === b.unreadCount),
  );

  const cleanExpired = Clock.currentTimeMillis.pipe(
    Effect.flatMap(removeExpired),
    Effect.catch((cause) =>
      Effect.logWarning("Could not expire read Chief inbox reports", storageError(cause)),
    ),
  );
  return { designate, post, read, status, cleanExpired };
});

export class ChiefInbox extends Context.Service<ChiefInbox, Effect.Success<typeof make>>()(
  "t3/chiefInbox/ChiefInbox",
) {}

export const layer = Layer.effect(ChiefInbox, make);

export const layerMaintenance = Layer.effectDiscard(
  ChiefInbox.use((inbox) =>
    inbox.cleanExpired.pipe(Effect.repeat(Schedule.spaced("1 hour")), Effect.forkScoped),
  ),
);

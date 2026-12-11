import {
  ChiefInboxContentLabel,
  ChiefInboxError,
  ChiefInboxStoredReport,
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
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

const UNREAD_LIMIT = 200;
const READ_PAGE_LIMIT = 10;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const HOST_SENDER_TITLE = "T3 host";

const StoredReportJson = Schema.fromJsonString(ChiefInboxStoredReport);
const encodeStoredReport = Schema.encodeEffect(StoredReportJson);
const decodeStoredReport = Schema.decodeUnknownEffect(StoredReportJson);

interface ReportArrival {
  readonly senderId: ThreadId;
  readonly chiefId: ThreadId;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changes = yield* PubSub.sliding<void>(1);
  const arrivals = yield* PubSub.sliding<ReportArrival>(32);
  const reportArrivals = PubSub.subscribe(arrivals).pipe(Effect.map(Stream.fromSubscription));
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

  const activeChief = sql`
    SELECT designation.thread_id
    FROM chief_inbox_designation AS designation
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = designation.thread_id
    WHERE thread.archived_at IS NULL AND thread.deleted_at IS NULL
      AND json_extract(thread.payload_json, '$.linkOrigin') IS NULL
  `;

  const removeExpired = (now: number) => {
    const cutoff = now - RETENTION_MS;
    return sql`
      DELETE FROM chief_inbox_entries
      WHERE read_at_ms <= ${cutoff}
        OR (
          read_at_ms IS NULL AND posted_at <= ${DateTime.formatIso(DateTime.makeUnsafe(cutoff))}
          AND chief_thread_id IS NOT (${activeChief})
        )
    `;
  };

  const storageError = () =>
    new ChiefInboxError({
      reason: "unavailable",
      message: "The Chief inbox is unavailable.",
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

  const requireRoom = Effect.fn("ChiefInbox.requireRoom")(function* () {
    const chiefId = yield* requireChief();
    if ((yield* unreadCount(chiefId)) >= UNREAD_LIMIT) {
      return yield* new ChiefInboxError({
        reason: "inbox-full",
        message:
          "Chief's inbox already has 200 unread reports. Chief must read reports before you can post again.",
      });
    }
    return chiefId;
  });

  // The sender may be archived by now: the report was authenticated when it was submitted.
  const deliverReport = Effect.fn("ChiefInbox.deliverReport")(
    function* (input: {
      readonly report: typeof ChiefInboxStoredReport.Type;
      readonly senderId: ThreadId | null;
      readonly text: string;
    }) {
      const { report, senderId, text } = input;
      const chiefId = yield* requireRoom();
      const [sender] =
        senderId === null
          ? []
          : yield* sql<{ title: string }>`
              SELECT title FROM orchestration_v2_projection_threads WHERE thread_id = ${senderId}
            `;
      const now = yield* Clock.currentTimeMillis;
      yield* sql`
        INSERT INTO chief_inbox_entries (
          chief_thread_id, sender_thread_id, sender_title, posted_at, text,
          origin_environment_id, report_id, report_json
        ) VALUES (
          ${chiefId}, ${senderId ?? ""},
          ${senderId === null ? HOST_SENDER_TITLE : (sender?.title ?? "Project Lead")},
          ${DateTime.formatIso(DateTime.makeUnsafe(now))}, ${text},
          ${report.originEnvironmentId}, ${report.reportId}, ${yield* encodeStoredReport(report)}
        )
        ON CONFLICT (origin_environment_id, report_id) WHERE report_id IS NOT NULL DO NOTHING
      `;
      if (senderId !== null) {
        yield* sql.afterCommit(PubSub.publish(arrivals, { senderId, chiefId }).pipe(Effect.asVoid));
      }
      yield* notifyCommit;
    },
    sql.withTransaction,
    Effect.catchTags({ SqlError: storageError, SchemaError: storageError }),
  );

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
    Effect.catchTags({ SqlError: storageError }),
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
      const chiefId = yield* requireRoom();
      const now = yield* Clock.currentTimeMillis;
      const [entry] = yield* sql<{ id: number }>`
      INSERT INTO chief_inbox_entries
        (chief_thread_id, sender_thread_id, sender_title, posted_at, text)
      VALUES (${chiefId}, ${senderId}, ${sender.title}, ${DateTime.formatIso(DateTime.makeUnsafe(now))}, ${text})
      RETURNING id
    `;
      yield* sql.afterCommit(PubSub.publish(arrivals, { senderId, chiefId }).pipe(Effect.asVoid));
      yield* notifyCommit;
      return entry!.id;
    },
    sql.withTransaction,
    Effect.catchTags({ SqlError: storageError }),
  );

  const read = Effect.fn("ChiefInbox.read")(
    function* (
      callerId: ThreadId,
      { after = 0, through }: typeof ChiefInboxReadInput.Type,
      senderLink: (senderId: ThreadId) => string,
    ): Effect.fn.Return<
      typeof ChiefInboxReadResult.Type,
      ChiefInboxError | SqlError | Schema.SchemaError
    > {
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
      // The sequence still includes IDs whose reports aged out.
      const [sequence] = yield* sql<{ seq: number }>`
        SELECT seq FROM sqlite_sequence WHERE name = 'chief_inbox_entries'
      `;
      if (Math.max(after, through ?? 0) > (sequence?.seq ?? 0)) {
        return yield* new ChiefInboxError({
          reason: "invalid-cursor",
          message: "The cursor is ahead of the Chief inbox. Read again without a cursor.",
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
        report_json: string | null;
      }>`
      SELECT id, sender_thread_id, sender_title, posted_at, text, read_at_ms, report_json
      FROM chief_inbox_entries
      WHERE chief_thread_id = ${chiefId} AND id > ${after}
        ${through === undefined ? sql`AND read_at_ms IS NULL` : sql`AND id <= ${through}`}
      ORDER BY id
      LIMIT ${READ_PAGE_LIMIT}
    `;
      const batchEnd = entries.at(-1)?.id ?? after;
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
        entries: yield* Effect.forEach(
          entries,
          Effect.fnUntraced(function* (entry) {
            const stored =
              entry.report_json === null ? null : yield* decodeStoredReport(entry.report_json);
            const toLinked = ({ leadThreadId, ...report }: NonNullable<typeof stored>) => ({
              ...report,
              ...(leadThreadId === null ? {} : { leadLink: senderLink(leadThreadId) }),
            });
            return {
              ...(entry.sender_thread_id === ""
                ? {}
                : { senderLink: senderLink(ThreadId.make(entry.sender_thread_id)) }),
              senderTitle: entry.sender_title,
              postedAt: entry.posted_at,
              contentLabel: ChiefInboxContentLabel,
              text: entry.text,
              ...(stored === null ? {} : { report: toLinked(stored) }),
            };
          }),
        ),
      };
    },
    sql.withTransaction,
    Effect.catchTags({ SqlError: storageError, SchemaError: storageError }),
  );

  const readStatus = sql<{ thread_id: string; unread_count: number }>`
    SELECT designation.thread_id, (
      SELECT COUNT(*) FROM chief_inbox_entries
      WHERE chief_thread_id = designation.thread_id AND read_at_ms IS NULL
    ) AS unread_count
    FROM (${activeChief}) AS designation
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
    Effect.andThen(notifyCommit),
    sql.withTransaction,
    Effect.catch((cause) => Effect.logWarning("Could not expire Chief inbox reports", cause)),
  );
  return { designate, post, deliverReport, read, status, cleanExpired, reportArrivals };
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

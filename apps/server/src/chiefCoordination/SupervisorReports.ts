import {
  ChiefInboxError,
  type EnvironmentId,
  ProjectId,
  ProjectReport,
  type ProjectReportInput,
  type ProjectReportReceipt,
  type ThreadId,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ChiefInbox from "../chiefInbox/ChiefInbox.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import { ChiefDelivery, SupervisorReport } from "./reportRecords.ts";

const MAX_BACKOFF_MS = 5 * 60 * 1000;

const messages = {
  disabled: "Chief coordination is off on this host.",
  forbidden: "Only a project's bound Lead thread can submit its report.",
  invalid: "A report needs text, and a merge handoff needs the pull request and its head.",
  conflict: "That clientRequestId was already used for a different report.",
};

export class ProjectReportError extends Schema.TaggedError<ProjectReportError>()(
  "ProjectReportError",
  { reason: Schema.Literals(["disabled", "forbidden", "invalid", "conflict"]) },
) {
  override get message(): string {
    return messages[this.reason];
  }
}

const DeliveryJson = Schema.fromJsonString(ChiefDelivery);
const encodeDelivery = Schema.encodeEffect(DeliveryJson);
const decodeDelivery = Schema.decodeUnknownEffect(DeliveryJson);
const SupervisorReportJson = Schema.fromJsonString(SupervisorReport);
const encodeSupervisorReport = Schema.encodeEffect(SupervisorReportJson);
const decodeSupervisorReport = Schema.decodeUnknownEffect(SupervisorReportJson);
const encodeContent = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      kind: ProjectReport.fields.kind,
      flag: ProjectReport.fields.flag,
      text: ProjectReport.fields.text,
      pullRequest: ProjectReport.fields.pullRequest,
    }),
  ),
);

const make = Effect.fn("SupervisorReports.make")(function* (host: {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const inbox = yield* ChiefInbox.ChiefInbox;
  const { environmentId } = host;
  const flagged = yield* PubSub.sliding<void>(1);
  /** Signals each committed report that should not wait for the next sweep. */
  const flaggedReports = PubSub.subscribe(flagged);

  /** The project this thread currently leads, with its route. */
  const leadOf = Effect.fn("SupervisorReports.leadOf")(function* (threadId: ThreadId) {
    const [row] = yield* sql<{ projectId: string; mode: "shadow" | "live" | null }>`
      SELECT binding.project_id AS projectId, route.route_mode AS mode
      FROM project_leads AS binding
      JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = binding.lead_thread_id AND thread.project_id = binding.project_id
      LEFT JOIN chief_coordination_enrollments AS route ON route.project_id = binding.project_id
      WHERE binding.state = 'bound' AND binding.lead_thread_id = ${threadId}
        AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
        AND json_extract(thread.payload_json, '$.linkOrigin') IS NULL
    `;
    return row === undefined ? null : { projectId: ProjectId.make(row.projectId), mode: row.mode };
  });

  // Outbox rows are never deleted, so their primary key is the permanent record of what was sent.
  const insertRow = Effect.fn("SupervisorReports.insertRow")(function* (row: {
    readonly reportId: string;
    readonly kind: "report-supervisor" | "report-chief";
    readonly payload: string;
    readonly now: number;
    readonly delivered: boolean;
  }) {
    yield* sql`
      INSERT INTO chief_coordination_outbox (
        origin_environment_id, request_id, destination_environment_id, destination_key,
        kind, payload_json, created_at_ms, available_at_ms, delivered_at_ms
      ) VALUES (
        ${environmentId}, ${row.reportId}, ${environmentId},
        ${row.kind === "report-chief" ? "chief" : "supervisor"}, ${row.kind}, ${row.payload},
        ${row.now}, ${row.now}, ${row.delivered ? row.now : null}
      )
    `;
  });

  const toInbox = Effect.fn("SupervisorReports.toInbox")(function* (delivery: ChiefDelivery) {
    const { senderThreadId, text, kind: _kind, ...report } = delivery;
    yield* inbox.deliverReport({ report, senderId: senderThreadId, text });
  });

  /** Queues a report for Chief. A report already queued or sent stays as it is. */
  const queueForChief = Effect.fn("SupervisorReports.queueForChief")(function* (
    delivery: ChiefDelivery,
    state: "pending" | "covered" = "pending",
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT OR IGNORE INTO chief_coordination_outbox (
        origin_environment_id, request_id, destination_environment_id, destination_key,
        kind, payload_json, created_at_ms, available_at_ms, delivered_at_ms
      ) VALUES (
        ${environmentId}, ${delivery.reportId}, ${environmentId}, 'chief', 'report-chief',
        ${yield* encodeDelivery(delivery)}, ${now}, ${now}, ${state === "covered" ? now : null}
      )
    `;
  });

  /** What an earlier submission with this ID said, and the receipt it was given. */
  const previousSubmission = Effect.fn("SupervisorReports.previousSubmission")(function* (
    reportId: string,
  ) {
    const rows = yield* sql<{ kind: string; payload: string }>`
      SELECT kind, payload_json AS payload FROM chief_coordination_outbox
      WHERE origin_environment_id = ${environmentId} AND request_id = ${reportId}
        AND kind IN ('report-supervisor', 'report-chief')
    `;
    const supervisor = rows.find((row) => row.kind === "report-supervisor");
    if (supervisor !== undefined) {
      const report = yield* decodeSupervisorReport(supervisor.payload);
      return { content: report, state: report.mode === "live" ? "queued" : "posted" } as const;
    }
    const [chief] = rows;
    if (chief === undefined) return null;
    const delivery = yield* decodeDelivery(chief.payload);
    return {
      content: { ...delivery, kind: delivery.kind ?? "progress" },
      state: "posted",
    } as const;
  });

  // The caller's thread comes from the authenticated tool call, never from the input.
  const submit = Effect.fn("SupervisorReports.submit")(function* (
    callerThreadId: ThreadId,
    input: ProjectReportInput,
  ) {
    if (!host.enabled) return yield* new ProjectReportError({ reason: "disabled" });
    const lead = yield* leadOf(callerThreadId);
    if (lead === null) return yield* new ProjectReportError({ reason: "forbidden" });
    const { clientRequestId, ...content } = input;
    if (
      content.text.trim().length === 0 ||
      (content.flag === "merge-handoff" && content.pullRequest === undefined)
    ) {
      return yield* new ProjectReportError({ reason: "invalid" });
    }
    const reportId = `report:${lead.projectId}:${clientRequestId}`;
    const previous = yield* previousSubmission(reportId);
    if (previous !== null) {
      if ((yield* encodeContent(previous.content)) !== (yield* encodeContent(content))) {
        return yield* new ProjectReportError({ reason: "conflict" });
      }
      return { reportId, state: previous.state } satisfies ProjectReportReceipt;
    }
    const now = yield* Clock.currentTimeMillis;
    const report: ProjectReport = {
      originEnvironmentId: environmentId,
      reportId,
      projectId: lead.projectId,
      leadThreadId: callerThreadId,
      ...content,
      submittedAtMs: now,
    };
    if (lead.mode !== null) {
      yield* insertRow({
        reportId,
        kind: "report-supervisor",
        payload: yield* encodeSupervisorReport({ ...report, mode: lead.mode }),
        now,
        delivered: false,
      });
    }
    if (content.flag !== "none") {
      yield* sql.afterCommit(PubSub.publish(flagged, undefined).pipe(Effect.asVoid));
    }
    if (lead.mode === "live") {
      return { reportId, state: "queued" } satisfies ProjectReportReceipt;
    }
    // Absent and shadow keep today's route: a missing or full inbox fails the call and records nothing.
    const delivery: ChiefDelivery = {
      originEnvironmentId: environmentId,
      reportId,
      projectId: lead.projectId,
      leadThreadId: callerThreadId,
      senderThreadId: callerThreadId,
      forwardedBy: "lead",
      reason: null,
      ...content,
    };
    yield* insertRow({
      reportId,
      kind: "report-chief",
      payload: yield* encodeDelivery(delivery),
      now,
      delivered: true,
    });
    yield* toInbox(delivery);
    return { reportId, state: "posted" } satisfies ProjectReportReceipt;
  }, sql.withTransaction);

  /** `t3_chief_inbox_post`, which a project on a route changes only for its bound Lead. */
  const postToChief = Effect.fn("SupervisorReports.postToChief")(function* (
    senderId: ThreadId,
    text: string,
  ) {
    const lead = host.enabled ? yield* leadOf(senderId) : null;
    if (lead?.mode === "live") {
      return yield* new ChiefInboxError({
        reason: "routed-lead",
        message: "This project reports through Supervisor. Use t3_project_report instead.",
      });
    }
    const entryId = yield* inbox.post(senderId, text);
    if (lead?.mode !== "shadow") return;
    const now = yield* Clock.currentTimeMillis;
    const reportId = `inbox:${entryId}`;
    yield* insertRow({
      reportId,
      kind: "report-supervisor",
      payload: yield* encodeSupervisorReport({
        originEnvironmentId: environmentId,
        reportId,
        projectId: lead.projectId,
        leadThreadId: senderId,
        kind: "progress",
        flag: "none",
        text,
        submittedAtMs: now,
        mode: "shadow",
      }),
      now,
      delivered: false,
    });
  }, sql.withTransaction);

  const deliverOne = Effect.fn("SupervisorReports.deliverOne")(function* (row: {
    readonly rowId: number;
    readonly payload: string;
    readonly attempts: number;
  }) {
    const delivery = yield* decodeDelivery(row.payload).pipe(Effect.option);
    const now = yield* Clock.currentTimeMillis;
    if (delivery._tag === "None") {
      yield* sql`
        UPDATE chief_coordination_outbox SET cancelled_at_ms = ${now} WHERE rowid = ${row.rowId}
      `;
      return yield* Effect.logError("Dropped a Chief report that cannot be read", {
        rowId: row.rowId,
      });
    }
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const claimed = yield* sql`
            UPDATE chief_coordination_outbox SET delivered_at_ms = ${now}
            WHERE rowid = ${row.rowId} AND delivered_at_ms IS NULL AND cancelled_at_ms IS NULL
            RETURNING request_id
          `;
          if (claimed.length > 0) yield* toInbox(delivery.value);
        }),
      )
      .pipe(
        // No Chief or a full inbox: the row stays pending and is tried again later.
        Effect.catchTags({
          ChiefInboxError: () => sql`
            UPDATE chief_coordination_outbox SET attempts = attempts + 1,
              available_at_ms = ${now + Math.min(MAX_BACKOFF_MS, 5_000 * 2 ** Math.min(row.attempts, 6))}
            WHERE rowid = ${row.rowId}
          `,
        }),
      );
  });

  const pendingDeliveries = Effect.fn("SupervisorReports.pendingDeliveries")(function* (
    dueBy: number,
  ) {
    return yield* sql<{ rowId: number; payload: string; attempts: number }>`
      SELECT rowid AS rowId, payload_json AS payload, attempts FROM chief_coordination_outbox
      WHERE kind = 'report-chief' AND available_at_ms <= ${dueBy}
        AND delivered_at_ms IS NULL AND cancelled_at_ms IS NULL
        AND origin_environment_id = ${environmentId}
      ORDER BY available_at_ms, rowid
      LIMIT 20
    `.pipe(NodeSqliteClient.readOnly);
  });

  const deliverPending = Effect.fn("SupervisorReports.deliverPending")(function* () {
    const rows = yield* pendingDeliveries(yield* Clock.currentTimeMillis);
    yield* Effect.forEach(rows, deliverOne, { discard: true });
  });

  const hasWork = Effect.map(pendingDeliveries(Number.MAX_SAFE_INTEGER), (rows) => rows.length > 0);

  // With coordination off, only what was already accepted for delivery still goes out.
  const setup = Effect.gen(function* () {
    if (!host.enabled && !(yield* hasWork)) return;
    const tick = deliverPending().pipe(
      Effect.andThen(host.enabled ? Effect.succeed(true) : hasWork),
      Effect.catch((cause) =>
        Effect.logWarning("Could not deliver project reports", { cause }).pipe(Effect.as(true)),
      ),
    );
    yield* forkParked(
      tick.pipe(Effect.repeat({ schedule: Schedule.spaced("5 seconds"), until: (more) => !more })),
    );
  });

  return { submit, postToChief, queueForChief, flaggedReports, deliverPending, setup };
});

export class SupervisorReports extends Context.Service<
  SupervisorReports,
  Effect.Success<ReturnType<typeof make>>
>()("t3/chiefCoordination/SupervisorReports") {}

export const layer = (host: { readonly environmentId: EnvironmentId; readonly enabled: boolean }) =>
  Layer.effect(SupervisorReports, make(host));

export const layerHost = Layer.unwrap(
  Effect.gen(function* () {
    const { chiefCoordination } = yield* FeatureFlags.FeatureFlags;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    return layer({
      environmentId: yield* environment.getEnvironmentId,
      enabled: chiefCoordination,
    });
  }),
);

export const layerMaintenance = Layer.effectDiscard(
  SupervisorReports.use((reports) => reports.setup),
);

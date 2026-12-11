import { expect, it } from "@effect/vitest";
import type { ProjectReportInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as ChiefInbox from "../chiefInbox/ChiefInbox.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import {
  chiefId,
  environmentId,
  goLive,
  leadThreadId,
  otherLeadId,
  otherProjectId,
  principalSessionId as principal,
  projectId,
  seed,
} from "./supervisorFixture.ts";
import * as Coordination from "./ChiefCoordination.ts";
import * as Operations from "./SupervisorOperations.ts";
import * as Reports from "./SupervisorReports.ts";
import * as Route from "./SupervisorRoute.ts";

const host = { environmentId, enabled: true };
const layerTest = Operations.layer(host).pipe(
  Layer.provideMerge(Coordination.layer({ ...host, ownerSubject: "owner" })),
  Layer.provideMerge(Reports.layer(host)),
  Layer.provideMerge(Route.layer({ ...host, liveEnabled: true })),
  Layer.provideMerge(ChiefInbox.layer),
  Layer.provideMerge(Sqlite.layerMemory),
);

const report = (clientRequestId: string, patch: Partial<ProjectReportInput> = {}) => ({
  clientRequestId,
  kind: "progress" as const,
  flag: "none" as const,
  text: `Report ${clientRequestId}`,
  ...patch,
});
const id = (clientRequestId: string, project: string = projectId) =>
  `report:${project}:${clientRequestId}`;

const setup = Effect.fnUntraced(function* (mode: "shadow" | "live") {
  const sql = yield* seed;
  const operations = yield* Operations.SupervisorOperations;
  const reports = yield* Reports.SupervisorReports;
  const routes = yield* Route.SupervisorRoute;
  const inbox = yield* ChiefInbox.ChiefInbox;
  for (const [project, lead] of [
    [projectId, leadThreadId],
    [otherProjectId, otherLeadId],
  ] as const) {
    yield* routes.set({
      projectId: project,
      mode: "shadow",
      leadThreadId: lead,
      principalSessionId: principal,
    });
  }
  if (mode === "live") {
    yield* goLive(sql);
    yield* sql`UPDATE chief_coordination_enrollments SET route_mode = 'live'`;
  }
  const entries = Effect.map(
    inbox
      .read(chiefId, { after: 0, through: 0 }, (thread) => `link:${thread}`)
      .pipe(Effect.andThen(inbox.read(chiefId, {}, (thread) => `link:${thread}`))),
    (page) => page.entries,
  );
  return { sql, operations, reports, routes, entries };
});

it.effect("answers a repeated accept with the same state, and refuses it once closed", () =>
  Effect.gen(function* () {
    const { operations, reports } = yield* setup("live");
    yield* reports.submit(leadThreadId, report("one"));
    const accepted = { reportId: id("one"), state: "accepted" };
    expect(yield* operations.accept(principal, id("one"))).toEqual(accepted);
    expect(yield* operations.accept(principal, id("one"))).toEqual(accepted);
    expect((yield* operations.sweep(principal, 0)).reports).toEqual([]);
    yield* operations.close(principal, id("one"));
    expect(yield* Effect.flip(operations.accept(principal, id("one")))).toMatchObject({
      reason: "closed",
      state: "closed",
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("answers a repeated close with closed, and refuses an unaccepted report", () =>
  Effect.gen(function* () {
    const { operations, reports } = yield* setup("live");
    yield* reports.submit(leadThreadId, report("one"));
    expect(yield* Effect.flip(operations.close(principal, id("one")))).toMatchObject({
      reason: "not-accepted",
      state: "queued",
    });
    yield* operations.accept(principal, id("one"));
    const closed = { reportId: id("one"), state: "closed" };
    expect(yield* operations.close(principal, id("one"))).toEqual(closed);
    expect(yield* operations.close(principal, id("one"))).toEqual(closed);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("answers a repeated escalate with its existing state and alerts Chief once", () =>
  Effect.gen(function* () {
    const { operations, reports, routes, entries } = yield* setup("live");
    const pullRequest = { url: "https://example.test/pull/1", headSha: "abcdef0" };
    yield* reports.submit(leadThreadId, report("one", { flag: "merge-handoff", pullRequest }));
    const escalate = operations.escalate(principal, {
      reportId: id("one"),
      reason: "merge-handoff",
    });
    expect(yield* escalate).toEqual({ reportId: id("one"), state: "delivered" });
    expect(yield* escalate).toEqual({ reportId: id("one"), state: "delivered" });
    // Still the same answer after the route is gone.
    yield* routes.clear(projectId);
    expect(yield* escalate).toEqual({ reportId: id("one"), state: "delivered" });
    expect(yield* entries).toMatchObject([
      { text: "Report one", report: { forwardedBy: "supervisor", pullRequest } },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("alerts a cross-project conflict once, in either order", () =>
  Effect.gen(function* () {
    const { operations, reports, entries } = yield* setup("live");
    yield* reports.submit(leadThreadId, report("one"));
    yield* reports.submit(otherLeadId, report("two"));
    const ids = [id("one"), id("two", otherProjectId)] as const;
    const first = yield* operations.escalate(principal, {
      reason: "major-conflict",
      reportId: ids[0],
      relatedReportId: ids[1],
    });
    const second = yield* operations.escalate(principal, {
      reason: "major-conflict",
      reportId: ids[1],
      relatedReportId: ids[0],
    });
    expect(second).toEqual(first);
    for (const reportId of ids) {
      expect(
        yield* operations.escalate(principal, { reason: "urgent-blocker", reportId }),
      ).toMatchObject({ state: "delivered" });
    }
    const alerts = yield* entries;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.text).toContain("Report one");
    expect(alerts[0]?.text).toContain("Report two");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records shadow escalations and nudges as proposals and sends nothing", () =>
  Effect.gen(function* () {
    const { operations, reports, routes, entries } = yield* setup("shadow");
    yield* reports.submit(leadThreadId, report("one", { flag: "urgent-blocker" }));
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(
        yield* operations.escalate(principal, { reportId: id("one"), reason: "urgent-blocker" }),
      ).toEqual({ reportId: id("one"), state: "proposed" });
      yield* operations.proposeNudge(principal, projectId, "status");
    }
    // Only the lead's own delivery reached Chief.
    expect(yield* entries).toHaveLength(1);
    expect((yield* routes.compare(projectId)).proposals).toMatchObject([
      { operation: "escalate", reportId: id("one") },
      { operation: "nudge", reason: "status" },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("escalates a finished nudge once, as a host entry", () =>
  Effect.gen(function* () {
    const { sql, operations, entries } = yield* setup("live");
    const reservation = `{"interventionId":"nudge-1","environmentId":"${environmentId}","projectId":"${projectId}","leadThreadId":"${leadThreadId}","expiresAtMs":1}`;
    yield* sql`
      INSERT INTO chief_coordination_interventions (
        environment_id, intervention_id, reservation_json, expires_at_ms, state,
        supervisor_peer_session_id
      ) VALUES (${environmentId}, 'nudge-1', ${reservation}, 1, 'pending', ${principal})
    `;
    const escalate = operations.escalate(principal, {
      interventionId: "nudge-1",
      reason: "unresponsive-lead",
    });
    expect(yield* Effect.flip(escalate)).toMatchObject({ reason: "nudge-pending" });
    yield* sql`UPDATE chief_coordination_interventions SET state = 'cancelled'`;
    expect(yield* escalate).toEqual({ reportId: "nudge:nudge-1", state: "delivered" });
    expect(yield* escalate).toEqual({ reportId: "nudge:nudge-1", state: "delivered" });
    expect(yield* entries).toMatchObject([
      { senderTitle: "T3 host", report: { leadLink: `link:${leadThreadId}` } },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("wakes a waiting sweep when a flagged report commits", () =>
  Effect.gen(function* () {
    const { operations, reports } = yield* setup("live");
    yield* reports.submit(leadThreadId, report("routine"));
    const waiting = yield* operations
      .sweep(principal, 50)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* reports.submit(leadThreadId, report("flagged", { flag: "urgent-blocker" }));
    // The test clock never advances, so only the flagged commit can end the wait.
    expect((yield* Fiber.join(waiting)).reports.map((item) => item.reportId)).toEqual([
      id("routine"),
      id("flagged"),
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("shows current lead and worker state without any conversation", () =>
  Effect.gen(function* () {
    const { sql, operations } = yield* setup("live");
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = '{"settledOverride":"settled","pullRequests":[{"url":"https://example.test/pull/2","source":"agent"}]}'
      WHERE thread_id = ${leadThreadId}
    `;
    expect((yield* operations.evidence(principal, projectId)).threads).toEqual([
      {
        threadId: leadThreadId,
        role: "lead",
        status: "idle",
        settled: true,
        snoozedUntil: null,
        pendingRequest: false,
        pullRequests: ["https://example.test/pull/2"],
      },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("gives a cleared route's principal nothing beyond how its reports ended", () =>
  Effect.gen(function* () {
    const { operations, reports, routes } = yield* setup("live");
    yield* reports.submit(leadThreadId, report("held"));
    yield* reports.submit(leadThreadId, report("done"));
    yield* reports.submit(leadThreadId, report("untaken"));
    yield* operations.accept(principal, id("held"));
    yield* operations.accept(principal, id("done"));
    yield* operations.close(principal, id("done"));
    yield* routes.clear(projectId);

    const forbidden = <A, E>(operation: Effect.Effect<A, E>) =>
      Effect.map(Effect.flip(operation), (error) =>
        expect(error).toMatchObject({ reason: "forbidden" }),
      );
    yield* forbidden(operations.evidence(principal, projectId));
    yield* forbidden(operations.route(principal, projectId));
    yield* forbidden(operations.proposeNudge(principal, projectId, "status"));
    yield* forbidden(operations.accept(principal, id("held")));
    yield* forbidden(operations.close(principal, id("held")));
    yield* forbidden(
      operations.escalate(principal, { reportId: id("held"), reason: "urgent-blocker" }),
    );
    expect(yield* operations.close(principal, id("done"))).toEqual({
      reportId: id("done"),
      state: "closed",
    });
    expect(yield* Effect.flip(operations.accept(principal, id("untaken")))).toMatchObject({
      reason: "cancelled",
    });
    expect(
      yield* operations.escalate(principal, { reportId: id("untaken"), reason: "urgent-blocker" }),
    ).toMatchObject({ reportId: id("untaken") });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses to escalate a closed report, in either route mode", () =>
  Effect.gen(function* () {
    const { operations, reports, entries } = yield* setup("live");
    yield* reports.submit(leadThreadId, report("one"));
    yield* reports.submit(leadThreadId, report("two"));
    yield* operations.accept(principal, id("one"));
    yield* operations.close(principal, id("one"));
    for (const related of [undefined, id("two")]) {
      expect(
        yield* Effect.flip(
          operations.escalate(principal, {
            reportId: id("one"),
            reason: "urgent-blocker",
            ...(related === undefined ? {} : { relatedReportId: related }),
          }),
        ),
      ).toMatchObject({ reason: "closed", state: "closed" });
    }
    expect(yield* entries).toEqual([]);
  }).pipe(Effect.provide(layerTest)),
);

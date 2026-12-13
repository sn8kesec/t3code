import {
  ChiefCoordinationDecision,
  ChiefCoordinationRecord,
  OrchestrationV2AppThreadJson,
  OrchestrationV2RuntimeRequestJson,
  SupervisorReservation,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { recordedMigrations } from "../databaseMigrationHead.ts";
import { migrationManifest, runMigrations } from "../Migrations.ts";
import {
  compareDatabaseContentDigests,
  computeDatabaseContentDigest,
  computeDatabaseSchemaFingerprint,
  copySqliteDatabaseConsistently,
  FixtureBackupError,
  generateAllMigrationHistoryFixtures,
  generateMigrationHistoryFixture,
  MIGRATION_HISTORY_FIXTURE_KINDS,
  MIGRATION_HISTORY_FIXTURE_SPECS,
  recopySqliteDatabase,
  SYNTHETIC_FIXTURE_DATA,
  VERIFIED_SCHEMA_FINGERPRINTS,
  verifyFixtureCopyIntegrity,
  withUncheckpointedWalSource,
  type MigrationHistoryFixtureKind,
} from "./syntheticFixtures.ts";

const decodeThreadPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeRuntimeRequestPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJson),
);
const decodeQuestionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ChiefCoordinationRecord.fields.question),
);
const decodeDecisionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ChiefCoordinationDecision),
);
const decodeCoordinationRecordJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ChiefCoordinationRecord),
);
const decodeReservationJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SupervisorReservation),
);

const isFixtureBackupError = Schema.is(FixtureBackupError);

const assertFailedWithFixtureBackupError = <A, E>(
  exit: Exit.Exit<A, E>,
  expectedOperation?: FixtureBackupError["operation"],
) => {
  assert.isTrue(Exit.isFailure(exit), "expected Effect failure with FixtureBackupError");
  if (Exit.isSuccess(exit)) return;
  const error = Cause.squash(exit.cause);
  assert.isTrue(isFixtureBackupError(error), `expected FixtureBackupError, got ${String(error)}`);
  if (isFixtureBackupError(error) && expectedOperation !== undefined) {
    assert.strictEqual(error.operation, expectedOperation);
  }
};

const readTailLedger = (ledger: ReadonlyArray<readonly [number, string]>) =>
  ledger.filter(([id]) => id >= 121);

const readSchemaSnapshot = Effect.fn("syntheticFixtures.test.readSchemaSnapshot")(function* (
  dbPath: string,
) {
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly type: string;
      readonly name: string;
      readonly sql: string | null;
    }>`
      SELECT type, name, sql FROM sqlite_master
      WHERE name NOT GLOB 'sqlite_*'
      ORDER BY type ASC, name ASC
    `;
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
    Effect.scoped,
  );
});

const inspectDatabase = Effect.fn("syntheticFixtures.test.inspectDatabase")(function* (
  dbPath: string,
) {
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON;`;
    const integrity = yield* sql<{ readonly integrity_check: string }>`PRAGMA integrity_check`;
    const foreignKeys = yield* sql`PRAGMA foreign_key_check`;
    const objects = yield* sql<{ readonly type: string; readonly name: string }>`
      SELECT type, name FROM sqlite_master
      WHERE name NOT GLOB 'sqlite_*'
      ORDER BY type, name
    `;
    const threads = yield* sql<{
      readonly thread_id: string;
      readonly payload_json: string;
    }>`
      SELECT thread_id, payload_json FROM orchestration_v2_projection_threads ORDER BY thread_id ASC
    `;
    const inboxDesignation = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM chief_inbox_designation
    `;
    const inboxEntries = yield* sql<{
      readonly id: number;
      readonly read_at_ms: number | null;
      readonly text: string;
    }>`
      SELECT id, read_at_ms, text FROM chief_inbox_entries ORDER BY id ASC
    `;
    const inboxSequence = yield* sql<{ readonly seq: number }>`
      SELECT seq FROM sqlite_sequence WHERE name = 'chief_inbox_entries'
    `;
    const runtimeRequests = yield* sql<{
      readonly runtime_request_id: string;
      readonly status: string;
      readonly payload_json: string;
    }>`
      SELECT runtime_request_id, status, payload_json
      FROM orchestration_v2_projection_runtime_requests
      ORDER BY runtime_request_id ASC
    `;

    const tableNames = new Set(objects.filter((o) => o.type === "table").map((o) => o.name));
    const triggerNames = new Set(objects.filter((o) => o.type === "trigger").map((o) => o.name));

    const questions = tableNames.has("chief_coordination_questions")
      ? yield* sql<{
          readonly request_id: string;
          readonly question_json: string;
          readonly decision_json: string | null;
          readonly acknowledged_at_ms: number | null;
          readonly dismissed_at_ms?: number | null;
        }>`
          SELECT * FROM chief_coordination_questions ORDER BY request_id ASC
        `
      : [];

    const enrollments = tableNames.has("chief_coordination_enrollments")
      ? yield* sql<{
          readonly project_id: string;
          readonly enabled: number;
          readonly questions_enabled?: number | null;
        }>`
          SELECT * FROM chief_coordination_enrollments ORDER BY project_id ASC
        `
      : [];

    const outbox = tableNames.has("chief_coordination_outbox")
      ? yield* sql<{
          readonly request_id: string;
          readonly destination_key: string;
          readonly kind: string;
          readonly payload_json: string;
          readonly delivered_at_ms: number | null;
          readonly cancelled_at_ms: number | null;
        }>`
          SELECT request_id, destination_key, kind, payload_json, delivered_at_ms, cancelled_at_ms
          FROM chief_coordination_outbox
          ORDER BY request_id ASC, kind ASC
        `
      : [];

    const interventions = tableNames.has("chief_coordination_interventions")
      ? yield* sql<{
          readonly intervention_id: string;
          readonly reservation_json: string;
          readonly expires_at_ms: number;
          readonly state: string;
        }>`
          SELECT intervention_id, reservation_json, expires_at_ms, state
          FROM chief_coordination_interventions
        `
      : [];

    const supervisors = tableNames.has("chief_coordination_supervisors")
      ? yield* sql<{
          readonly session_id: string;
          readonly wal_probe_note?: string | null;
        }>`
          SELECT * FROM chief_coordination_supervisors ORDER BY session_id ASC
        `
      : [];

    return {
      integrity,
      foreignKeys,
      tableNames,
      triggerNames,
      threads,
      inboxDesignation,
      inboxEntries,
      inboxSequence: inboxSequence[0]?.seq ?? 0,
      runtimeRequests,
      questions,
      enrollments,
      outbox,
      interventions,
      supervisors,
    };
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
    Effect.scoped,
  );
});

describe("migrationHistory synthetic fixtures", () => {
  it.effect(
    "generates every migration history twice with byte-identical deterministic output, source-verified digests, and pinned schema fingerprints",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const firstDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mig-hist-a-" });
        const secondDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mig-hist-b-" });

        const firstRun = yield* generateAllMigrationHistoryFixtures(firstDir);
        const secondRun = yield* generateAllMigrationHistoryFixtures(secondDir);

        assert.deepStrictEqual(
          firstRun.map((f) => f.kind),
          [...MIGRATION_HISTORY_FIXTURE_KINDS],
        );
        assert.deepStrictEqual(
          secondRun.map((f) => f.kind),
          [...MIGRATION_HISTORY_FIXTURE_KINDS],
        );

        const byKind = new Map(firstRun.map((fixture) => [fixture.kind, fixture]));

        for (let index = 0; index < MIGRATION_HISTORY_FIXTURE_KINDS.length; index++) {
          const first = firstRun[index]!;
          const second = secondRun[index]!;
          const spec = MIGRATION_HISTORY_FIXTURE_SPECS[first.kind];

          assert.strictEqual(first.sha256, second.sha256, `${first.kind} SHA-256 mismatch`);
          assert.strictEqual(
            first.byteLength,
            second.byteLength,
            `${first.kind} byteLength mismatch`,
          );
          assert.strictEqual(
            first.sourceContentDigest.digest,
            second.sourceContentDigest.digest,
            `${first.kind} source content digest mismatch`,
          );
          assert.strictEqual(
            first.contentDigest.digest,
            first.sourceContentDigest.digest,
            `${first.kind} copy content digest diverged from source`,
          );
          assert.strictEqual(
            first.copiedVia,
            first.kind === "fresh" ? "empty-file" : "sqlite-backup",
          );
          assert.strictEqual(second.copiedVia, first.copiedVia);

          const firstBytes = yield* fs.readFile(first.path);
          const secondBytes = yield* fs.readFile(second.path);
          assert.strictEqual(
            Buffer.compare(firstBytes, secondBytes),
            0,
            `${first.kind} SQLite bytes differ across runs`,
          );

          // No WAL/SHM/journal sidecars should remain next to generated fixtures.
          for (const suffix of ["-wal", "-shm", "-journal"]) {
            assert.isFalse(
              yield* fs.exists(`${first.path}${suffix}`),
              `${first.kind} left sidecar ${suffix}`,
            );
          }

          // Check copy integrity against the retained pre-copy source digest, not the copy's own.
          const integrity = yield* verifyFixtureCopyIntegrity({
            path: first.path,
            copiedVia: first.copiedVia,
            expectedContentDigest: first.sourceContentDigest,
          });
          assert.isTrue(
            integrity.ok,
            `${first.kind} integrity issues: ${integrity.issues.join(",")}`,
          );
          assert.deepStrictEqual(integrity.issues, []);

          assert.deepStrictEqual(first.ledger, spec.expectedLedger);
          assert.deepStrictEqual(second.ledger, spec.expectedLedger);
          assert.strictEqual(first.verification, spec.verification);
          assert.strictEqual(first.sourceCommit, spec.sourceCommit);

          // Confirm T3's read-only ledger inspector agrees with the generated fixture.
          const readBack = recordedMigrations(first.path);
          assert.isNotNull(readBack);
          assert.deepStrictEqual(
            readBack!.map((row) => [row.id, row.name] as const),
            spec.expectedLedger,
          );
        }

        // Verify pinned per-object schema fingerprints for the verified variants,
        // and confirm candidate-129 / wal-uncheckpointed remain pinned at migration id <= 129.
        assert.strictEqual(byKind.get("candidate-129")!.ledger.at(-1)?.[0], 129);
        assert.strictEqual(byKind.get("wal-uncheckpointed")!.ledger.at(-1)?.[0], 129);
        for (const pinnedKind of ["main-123", "candidate-129", "old-.22"] as const) {
          const fp = yield* computeDatabaseSchemaFingerprint(byKind.get(pinnedKind)!.path);
          const expected = VERIFIED_SCHEMA_FINGERPRINTS[pinnedKind];
          assert.strictEqual(fp.objectCount, expected.objectCount, `${pinnedKind} objectCount`);
          assert.strictEqual(fp.tableCount, expected.tableCount, `${pinnedKind} tableCount`);
          assert.strictEqual(fp.indexCount, expected.indexCount, `${pinnedKind} indexCount`);
          assert.strictEqual(fp.triggerCount, expected.triggerCount, `${pinnedKind} triggerCount`);
          assert.strictEqual(fp.digest, expected.digest, `${pinnedKind} schema fingerprint drift`);
        }

        // old-.23 matches old-.22 DDL; wal-uncheckpointed diverges from candidate-129 DDL.
        const old23Fp = yield* computeDatabaseSchemaFingerprint(byKind.get("old-.23")!.path);
        assert.strictEqual(old23Fp.digest, VERIFIED_SCHEMA_FINGERPRINTS["old-.22"].digest);
        const walFp = yield* computeDatabaseSchemaFingerprint(
          byKind.get("wal-uncheckpointed")!.path,
        );
        assert.notStrictEqual(walFp.digest, VERIFIED_SCHEMA_FINGERPRINTS["candidate-129"].digest);

        // Verify exact divergent tail ledgers (ids >= 121).
        const expectedTails: Record<
          MigrationHistoryFixtureKind,
          ReadonlyArray<readonly [number, string]>
        > = {
          fresh: [],
          "main-123": [
            [121, "ProjectLeads"],
            [122, "ChiefInbox"],
            [123, "ProjectAssociations"],
          ],
          "candidate-129": [
            [121, "ProjectLeads"],
            [122, "ChiefInbox"],
            [123, "ProjectAssociations"],
            [124, "ChiefCoordination"],
            [125, "SupervisorInterventions"],
            [126, "ChiefQuestionLifecycle"],
            [127, "ChiefQuestionEnrollment"],
            [128, "SupervisorPeerBinding"],
            [129, "SupervisorReporting"],
          ],
          "old-.22": [
            [121, "ProjectLeads"],
            [122, "ChiefInbox"],
            [123, "ChiefCoordination"],
            [124, "SupervisorInterventions"],
            [125, "ChiefQuestionLifecycle"],
            [126, "ChiefQuestionEnrollment"],
          ],
          "old-.23": [
            [121, "ProjectLeads"],
            [122, "ChiefInbox"],
            [123, "ChiefCoordination"],
            [124, "SupervisorInterventions"],
            [125, "ChiefQuestionLifecycle"],
            [126, "ChiefQuestionEnrollment"],
          ],
          partial: [
            [121, "ProjectLeads"],
            [122, "ChiefInbox"],
            [123, "ProjectAssociations"],
            [124, "ChiefCoordination"],
            [125, "SupervisorInterventions"],
          ],
          future: [
            [121, "ProjectLeads"],
            [122, "ChiefInbox"],
            [123, "ProjectAssociations"],
            [124, "ChiefCoordination"],
            [125, "SupervisorInterventions"],
            [126, "ChiefQuestionLifecycle"],
            [127, "ChiefQuestionEnrollment"],
            [128, "SupervisorPeerBinding"],
            [129, "SupervisorReporting"],
            [130, "FutureSyntheticMigration"],
          ],
          unknown: [
            [121, "ProjectLeads"],
            [122, "ChiefInbox"],
            [123, "UnknownSiteMigration"],
          ],
          "wal-uncheckpointed": [
            [121, "ProjectLeads"],
            [122, "ChiefInbox"],
            [123, "ProjectAssociations"],
            [124, "ChiefCoordination"],
            [125, "SupervisorInterventions"],
            [126, "ChiefQuestionLifecycle"],
            [127, "ChiefQuestionEnrollment"],
            [128, "SupervisorPeerBinding"],
            [129, "SupervisorReporting"],
          ],
        };

        for (const kind of MIGRATION_HISTORY_FIXTURE_KINDS) {
          assert.deepStrictEqual(readTailLedger(byKind.get(kind)!.ledger), expectedTails[kind]);
        }

        // Fresh is an empty 0-byte file; .22 and .23 are distinct fixtures with distinct rows.
        assert.strictEqual(byKind.get("fresh")!.byteLength, 0);
        assert.strictEqual(byKind.get("old-.22")!.verification, "verified");
        assert.strictEqual(byKind.get("old-.23")!.verification, "source-commit-unverified");
        assert.notStrictEqual(byKind.get("old-.22")!.sha256, byKind.get("old-.23")!.sha256);
        assert.notStrictEqual(
          byKind.get("candidate-129")!.contentDigest.digest,
          byKind.get("wal-uncheckpointed")!.contentDigest.digest,
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "seeds application rows that decode through the real projection, relay, and Supervisor schemas",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mig-hist-rows-" });
        const fixtures = yield* generateAllMigrationHistoryFixtures(dir);
        const {
          environmentId,
          inboxEntries,
          requests,
          runtimeQuestionIds,
          projects,
          threads,
          interventionId,
          walSupervisor,
        } = SYNTHETIC_FIXTURE_DATA;

        for (const fixture of fixtures) {
          if (fixture.kind === "fresh") {
            assert.strictEqual(fixture.byteLength, 0);
            continue;
          }

          const state = yield* inspectDatabase(fixture.path);
          assert.deepStrictEqual(state.integrity, [{ integrity_check: "ok" }]);
          assert.deepStrictEqual(state.foreignKeys, []);

          // Decode every thread payload through OrchestrationV2AppThreadJson.
          assert.strictEqual(state.threads.length, 4);
          for (const threadRow of state.threads) {
            const decodedThread = yield* decodeThreadPayload(threadRow.payload_json);
            assert.strictEqual(decodedThread.id, threadRow.thread_id);
          }

          // Decode every runtime request payload through OrchestrationV2RuntimeRequestJson
          // and verify ChiefQuestionRelay's `answers[questionId]` shape on resolved requests.
          assert.strictEqual(state.runtimeRequests.length, 4);
          const decodedRequests = new Map<
            string,
            Schema.Schema.Type<typeof OrchestrationV2RuntimeRequestJson>
          >();
          for (const reqRow of state.runtimeRequests) {
            const decoded = yield* decodeRuntimeRequestPayload(reqRow.payload_json);
            assert.strictEqual(decoded.id, reqRow.runtime_request_id);
            assert.strictEqual(decoded.status, reqRow.status);
            decodedRequests.set(reqRow.runtime_request_id, decoded);
          }

          const answeredReq = decodedRequests.get(requests.answeredId)!;
          assert.strictEqual(answeredReq.status, "resolved");
          assert.strictEqual(answeredReq.answers?.[runtimeQuestionIds.answered], "approve");

          const outsideCardReq = decodedRequests.get(requests.outsideCardId)!;
          assert.strictEqual(outsideCardReq.status, "resolved");
          assert.strictEqual(outsideCardReq.answers?.[runtimeQuestionIds.outsideCard], "proceed");

          const openReq = decodedRequests.get(requests.openId)!;
          assert.strictEqual(openReq.status, "pending");
          assert.isUndefined(openReq.answers);

          // Chief inbox designation, read/unread entries, and sequence exist in every non-fresh DB.
          assert.deepStrictEqual(state.inboxDesignation, [{ thread_id: threads.chief }]);
          assert.deepStrictEqual(
            state.inboxEntries.map((row) => [row.id, row.read_at_ms !== null] as const),
            [
              [inboxEntries.readFirstId, true],
              [inboxEntries.readSecondId, true],
              [inboxEntries.unreadOpenId, false],
            ],
          );
          assert.strictEqual(state.inboxSequence, inboxEntries.unreadOpenId);

          // ProjectAssociations table and triggers match the history variant.
          const expectsProjectAssociations =
            fixture.kind === "main-123" ||
            fixture.kind === "partial" ||
            fixture.kind === "candidate-129" ||
            fixture.kind === "future" ||
            fixture.kind === "wal-uncheckpointed";
          assert.strictEqual(
            state.tableNames.has("project_association_requests"),
            expectsProjectAssociations,
          );
          assert.strictEqual(
            state.triggerNames.has("project_association_member_lead_insert"),
            expectsProjectAssociations,
          );
          assert.strictEqual(
            state.triggerNames.has("project_association_member_lead_update"),
            expectsProjectAssociations,
          );

          if (fixture.kind === "future") {
            assert.isTrue(state.tableNames.has("synthetic_future_state"));
          }
          if (fixture.kind === "unknown") {
            assert.isTrue(state.tableNames.has("unknown_site_extension"));
          }
          if (fixture.kind === "wal-uncheckpointed") {
            assert.deepStrictEqual(
              state.supervisors.map((row) => ({
                session_id: row.session_id,
                wal_probe_note: row.wal_probe_note,
              })),
              [
                {
                  session_id: walSupervisor.sessionId,
                  wal_probe_note: walSupervisor.addedColumnValue,
                },
              ],
            );
          }

          const hasChiefCoordination = fixture.kind !== "main-123" && fixture.kind !== "unknown";
          if (!hasChiefCoordination) {
            assert.isFalse(state.tableNames.has("chief_coordination_questions"));
            continue;
          }

          assert.isTrue(state.tableNames.has("chief_coordination_questions"));

          // Decode pending Supervisor intervention through SupervisorReservation and check its matching nudge outbox row.
          assert.strictEqual(state.interventions.length, 1);
          const intervention = state.interventions[0]!;
          assert.strictEqual(intervention.intervention_id, interventionId);
          assert.strictEqual(intervention.state, "pending");
          const decodedReservation = yield* decodeReservationJson(intervention.reservation_json);
          assert.deepStrictEqual(decodedReservation, {
            interventionId,
            environmentId,
            projectId: projects.alpha,
            leadThreadId: threads.leadAlpha,
            expiresAtMs: intervention.expires_at_ms,
          });

          const nudgeRow = state.outbox.find(
            (row) => row.request_id === interventionId && row.kind === "supervisor-nudge",
          );
          assert.isDefined(nudgeRow);
          assert.strictEqual(nudgeRow!.destination_key, threads.leadAlpha);
          assert.isNull(nudgeRow!.delivered_at_ms);
          assert.isNull(nudgeRow!.cancelled_at_ms);
          assert.deepStrictEqual(
            yield* decodeReservationJson(nudgeRow!.payload_json),
            decodedReservation,
          );

          // Decode every outbox payload with its real contract schema.
          for (const outboxRow of state.outbox) {
            if (outboxRow.kind === "supervisor-nudge") {
              yield* decodeReservationJson(outboxRow.payload_json);
            } else {
              const decodedRecord = yield* decodeCoordinationRecordJson(outboxRow.payload_json);
              assert.strictEqual(decodedRecord.requestId, outboxRow.request_id);
            }
          }

          const questionsById = new Map(state.questions.map((row) => [row.request_id, row]));
          const answeredRow = questionsById.get(requests.answeredId);
          const openRow = questionsById.get(requests.openId);
          const pendingAckRow = questionsById.get(requests.pendingAckId);
          assert.isDefined(answeredRow);
          assert.isDefined(openRow);
          assert.isDefined(pendingAckRow);

          const decodedAnsweredQuestion = yield* decodeQuestionJson(answeredRow!.question_json);
          const decodedAnsweredDecision = yield* decodeDecisionJson(answeredRow!.decision_json!);
          assert.strictEqual(decodedAnsweredQuestion.recommendation, "Approve");
          assert.strictEqual(decodedAnsweredDecision.choice, "Approve");
          assert.isNotNull(answeredRow!.acknowledged_at_ms);

          const decodedOpenQuestion = yield* decodeQuestionJson(openRow!.question_json);
          assert.strictEqual(decodedOpenQuestion.recommendation, "Isolated copy");
          assert.isNull(openRow!.decision_json);
          assert.isNull(openRow!.acknowledged_at_ms);

          const decodedPendingDecision = yield* decodeDecisionJson(pendingAckRow!.decision_json!);
          assert.strictEqual(decodedPendingDecision.choice, "Defer");
          assert.isNull(pendingAckRow!.acknowledged_at_ms);

          // pendingAckId has its delivered 'question-opened' row AND pending 'question-answered' row.
          assert.isTrue(
            state.outbox.some(
              (row) =>
                row.request_id === requests.pendingAckId &&
                row.kind === "question-opened" &&
                row.delivered_at_ms !== null &&
                row.cancelled_at_ms === null,
            ),
          );
          assert.isTrue(
            state.outbox.some(
              (row) =>
                row.request_id === requests.pendingAckId &&
                row.kind === "question-answered" &&
                row.delivered_at_ms === null &&
                row.cancelled_at_ms === null,
            ),
          );
          assert.isTrue(
            state.outbox.some(
              (row) =>
                row.request_id === requests.openId &&
                row.kind === "question-opened" &&
                row.delivered_at_ms === null &&
                row.cancelled_at_ms === null,
            ),
          );

          // Check .22 vs .23 behavioral divergence on out-of-card answers and deleted-project enrollment.
          const enrolledProjectIds = state.enrollments.map((row) => row.project_id);
          if (fixture.kind === "old-.22") {
            const outside = questionsById.get(requests.outsideCardId)!;
            assert.isNull(outside.decision_json);
            assert.isNull(outside.acknowledged_at_ms);
            assert.isNotNull(outside.dismissed_at_ms);
            assert.deepStrictEqual(enrolledProjectIds, [projects.alpha, projects.deleted]);
          } else if (fixture.kind !== "partial") {
            const outside = questionsById.get(requests.outsideCardId)!;
            const outsideDecision = yield* decodeDecisionJson(outside.decision_json!);
            assert.deepStrictEqual(outsideDecision, {
              choice: "Proceed",
              decidedBy: { kind: "user", subject: "thread-response" },
            });
            assert.isNotNull(outside.acknowledged_at_ms);
            assert.isNull(outside.dismissed_at_ms);
            assert.deepStrictEqual(enrolledProjectIds, [projects.alpha]);
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reproduces BadState refusal on divergent ledgers and clean upgrade on fresh/main-123/partial",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mig-hist-compat-" });

        for (const [kind, expectedErrorFragment] of [
          ["old-.22", "123_ProjectAssociations (recorded: ChiefCoordination)"],
          ["old-.23", "123_ProjectAssociations (recorded: ChiefCoordination)"],
          ["unknown", "123_ProjectAssociations (recorded: UnknownSiteMigration)"],
        ] as const) {
          const dbPath = path.join(dir, `${kind}.sqlite`);
          yield* generateMigrationHistoryFixture(kind, dbPath);
          const exit = yield* Effect.exit(runMigrations()).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
            Effect.scoped,
          );
          assert.isTrue(Exit.isFailure(exit), `${kind} should be refused by runMigrations`);
          assert.include(String(exit), expectedErrorFragment);
        }

        for (const kind of ["fresh", "main-123", "partial"] as const) {
          const dbPath = path.join(dir, `${kind}.sqlite`);
          yield* generateMigrationHistoryFixture(kind, dbPath);
          yield* runMigrations().pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
            Effect.scoped,
          );
          const after = recordedMigrations(dbPath);
          assert.isNotNull(after);
          assert.deepStrictEqual(
            after!.map((row) => [row.id, row.name] as const),
            migrationManifest,
          );
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "catches WAL-only Supervisor row loss, WAL-only column drift, and re-copied main-file-only snapshots via provenance and content digests",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mig-hist-wal-" });

        // Reference candidate-129 schema for verifying false-match behavior on unsafe copies.
        const candidateRefPath = path.join(dir, "candidate-ref.sqlite");
        yield* generateMigrationHistoryFixture("candidate-129", candidateRefPath);
        const candidateSchema = yield* readSchemaSnapshot(candidateRefPath);

        const sourcePath = path.join(dir, "live-wal-source.sqlite");
        const walSource = yield* withUncheckpointedWalSource(sourcePath);

        // Phase 1: commit a WAL-only Supervisor row while main file stays unchanged.
        const phase1 = yield* walSource.commitWalOnlySupervisorRow();
        assert.isAbove(phase1.walByteLength, 0);
        assert.strictEqual(phase1.mainFileSha256, walSource.mainFileSha256AtCheckpoint);

        // Phase 1 consistent copies (SQLite backup + VACUUM INTO) recover the WAL-only row and match source digest.
        for (const method of ["sqlite-backup", "vacuum-into"] as const) {
          const destPath = path.join(dir, `phase1-${method}.sqlite`);
          const copy = yield* copySqliteDatabaseConsistently(walSource.dbPath, destPath, method);
          assert.strictEqual(copy.copiedVia, method);
          assert.deepStrictEqual(copy.recopiedVia, []);
          assert.strictEqual(copy.contentDigest.digest, phase1.sourceContentDigest.digest);

          const check = yield* verifyFixtureCopyIntegrity({
            path: copy.path,
            copiedVia: copy.copiedVia,
            expectedContentDigest: phase1.sourceContentDigest,
            sourcePath: walSource.dbPath,
          });
          assert.isTrue(check.ok, `phase1 ${method} failed: ${check.issues.join(",")}`);
          assert.strictEqual(check.journalHeaderMode, "rollback");

          const state = yield* inspectDatabase(copy.path);
          assert.strictEqual(state.supervisors.length, 1);
          assert.strictEqual(
            state.supervisors[0]?.session_id,
            SYNTHETIC_FIXTURE_DATA.walSupervisor.sessionId,
          );
        }

        // Phase 1 data-only loss: copying the main file alone loses only the Supervisor row while matching candidate-129 schema.
        const phase1RawPath = path.join(dir, "phase1-raw-main-only.sqlite");
        yield* fs.copyFile(walSource.dbPath, phase1RawPath);
        const phase1RawSchema = yield* readSchemaSnapshot(phase1RawPath);
        assert.deepStrictEqual(phase1RawSchema, candidateSchema);
        const phase1RawState = yield* inspectDatabase(phase1RawPath);
        assert.deepStrictEqual(phase1RawState.integrity, [{ integrity_check: "ok" }]);
        assert.deepStrictEqual(phase1RawState.foreignKeys, []);
        assert.strictEqual(phase1RawState.supervisors.length, 0);

        // Re-copying that incomplete main file via VACUUM INTO still passes integrity/FK/schema, yet must be refused.
        const phase1RecopiedPath = path.join(dir, "phase1-raw-then-vacuum.sqlite");
        const phase1Recopied = yield* recopySqliteDatabase(
          {
            path: phase1RawPath,
            copiedVia: "raw-main-file-only",
            sourceContentDigest: phase1.sourceContentDigest,
          },
          phase1RecopiedPath,
          "vacuum-into",
        );
        // Re-copying must preserve original unsafe provenance and never upgrade it.
        assert.strictEqual(phase1Recopied.copiedVia, "raw-main-file-only");
        assert.deepStrictEqual(phase1Recopied.recopiedVia, ["vacuum-into"]);
        assert.deepStrictEqual(yield* readSchemaSnapshot(phase1Recopied.path), candidateSchema);

        const phase1RecopiedCheck = yield* verifyFixtureCopyIntegrity({
          path: phase1Recopied.path,
          copiedVia: phase1Recopied.copiedVia,
          expectedContentDigest: phase1.sourceContentDigest,
        });
        assert.isFalse(phase1RecopiedCheck.ok);
        assert.include(phase1RecopiedCheck.issues, "untrusted-copy-provenance");
        assert.include(phase1RecopiedCheck.issues, "content-digest-mismatch");
        assert.deepStrictEqual(
          phase1RecopiedCheck.contentComparison?.mismatchedTables.map((t) => ({
            table: t.table,
            expectedRowCount: t.expectedRowCount,
            actualRowCount: t.actualRowCount,
          })),
          [
            {
              table: "chief_coordination_supervisors",
              expectedRowCount: 1,
              actualRowCount: 0,
            },
          ],
        );

        // Even if provenance were mislabeled as trusted on a data-only-loss copy, content digest alone refuses it.
        const dataLossOnlyCheck = yield* verifyFixtureCopyIntegrity({
          path: phase1Recopied.path,
          copiedVia: "vacuum-into",
          expectedContentDigest: phase1.sourceContentDigest,
        });
        assert.isFalse(dataLossOnlyCheck.ok);
        assert.deepStrictEqual(dataLossOnlyCheck.issues, ["content-digest-mismatch"]);

        // Phase 2: commit a WAL-only column change on chief_coordination_supervisors without checkpointing.
        const phase2 = yield* walSource.commitWalOnlyColumnChange();
        assert.isAbove(phase2.walByteLength, phase1.walByteLength);
        assert.strictEqual(phase2.mainFileSha256, walSource.mainFileSha256AtCheckpoint);

        // Phase 2 consistent copies (SQLite backup + VACUUM INTO) capture both the row and added column.
        for (const method of ["sqlite-backup", "vacuum-into"] as const) {
          const destPath = path.join(dir, `phase2-${method}.sqlite`);
          const copy = yield* copySqliteDatabaseConsistently(walSource.dbPath, destPath, method);
          assert.strictEqual(copy.copiedVia, method);
          assert.deepStrictEqual(copy.recopiedVia, []);
          assert.strictEqual(copy.contentDigest.digest, phase2.sourceContentDigest.digest);

          const check = yield* verifyFixtureCopyIntegrity({
            path: copy.path,
            copiedVia: copy.copiedVia,
            expectedContentDigest: phase2.sourceContentDigest,
            sourcePath: walSource.dbPath,
          });
          assert.isTrue(check.ok, `phase2 ${method} failed: ${check.issues.join(",")}`);

          const schema = yield* readSchemaSnapshot(copy.path);
          assert.notDeepEqual(schema, candidateSchema);
          const supervisorTableSql = schema.find(
            (obj) => obj.type === "table" && obj.name === "chief_coordination_supervisors",
          )?.sql;
          assert.include(
            supervisorTableSql ?? "",
            SYNTHETIC_FIXTURE_DATA.walSupervisor.addedColumnName,
          );

          const state = yield* inspectDatabase(copy.path);
          assert.strictEqual(
            state.supervisors[0]?.wal_probe_note,
            SYNTHETIC_FIXTURE_DATA.walSupervisor.addedColumnValue,
          );
        }

        // Phase 2 main-file-only copy gives a false schema match to candidate-129 and loses row + column.
        const phase2RawPath = path.join(dir, "phase2-raw-main-only.sqlite");
        yield* fs.copyFile(walSource.dbPath, phase2RawPath);
        assert.deepStrictEqual(yield* readSchemaSnapshot(phase2RawPath), candidateSchema);

        const phase2RawCheck = yield* verifyFixtureCopyIntegrity({
          path: phase2RawPath,
          copiedVia: "raw-main-file-only",
          expectedContentDigest: phase2.sourceContentDigest,
          sourcePath: walSource.dbPath,
        });
        assert.isFalse(phase2RawCheck.ok);
        assert.strictEqual(phase2RawCheck.journalHeaderMode, "wal");
        assert.include(phase2RawCheck.issues, "untrusted-copy-provenance");
        assert.include(phase2RawCheck.issues, "wal-mode-without-sidecar");
        assert.include(phase2RawCheck.issues, "stale-wal-omitted");
        assert.include(phase2RawCheck.issues, "content-digest-mismatch");

        // A controlled .db + -wal pair copy does NOT falsely report stale-wal-omitted.
        const phase2PairPath = path.join(dir, "phase2-wal-pair.sqlite");
        yield* fs.copyFile(walSource.dbPath, phase2PairPath);
        yield* fs.copyFile(walSource.walPath, `${phase2PairPath}-wal`);
        const phase2PairCheck = yield* verifyFixtureCopyIntegrity({
          path: phase2PairPath,
          copiedVia: "sqlite-backup",
          expectedContentDigest: phase2.sourceContentDigest,
          sourcePath: walSource.dbPath,
        });
        assert.isFalse(phase2PairCheck.ok);
        assert.include(phase2PairCheck.issues, "unexpected-wal-sidecar");
        assert.notInclude(phase2PairCheck.issues, "stale-wal-omitted");

        // Running VACUUM INTO on the incomplete main-file-only copy turns header into rollback and
        // passes integrity/FK/schema checks, yet must still be refused by provenance AND content digest.
        const phase2RecopiedPath = path.join(dir, "phase2-raw-then-vacuum.sqlite");
        const phase2Recopied = yield* recopySqliteDatabase(
          {
            path: phase2RawPath,
            copiedVia: "raw-main-file-only",
            sourceContentDigest: phase2.sourceContentDigest,
          },
          phase2RecopiedPath,
          "vacuum-into",
        );
        assert.strictEqual(phase2Recopied.copiedVia, "raw-main-file-only");
        assert.deepStrictEqual(phase2Recopied.recopiedVia, ["vacuum-into"]);
        assert.deepStrictEqual(yield* readSchemaSnapshot(phase2Recopied.path), candidateSchema);

        const phase2RecopiedState = yield* inspectDatabase(phase2Recopied.path);
        assert.deepStrictEqual(phase2RecopiedState.integrity, [{ integrity_check: "ok" }]);
        assert.deepStrictEqual(phase2RecopiedState.foreignKeys, []);
        assert.strictEqual(phase2RecopiedState.supervisors.length, 0);

        const phase2RecopiedCheck = yield* verifyFixtureCopyIntegrity({
          path: phase2Recopied.path,
          copiedVia: phase2Recopied.copiedVia,
          expectedContentDigest: phase2.sourceContentDigest,
        });
        assert.isFalse(phase2RecopiedCheck.ok);
        assert.strictEqual(phase2RecopiedCheck.journalHeaderMode, "rollback");
        assert.include(phase2RecopiedCheck.issues, "untrusted-copy-provenance");
        assert.include(phase2RecopiedCheck.issues, "content-digest-mismatch");

        // Re-backing up an unsafe copy via sqlite-backup must also never upgrade provenance.
        const phase2RebackedPath = path.join(dir, "phase2-raw-then-backup.sqlite");
        const phase2Rebacked = yield* recopySqliteDatabase(
          phase2Recopied,
          phase2RebackedPath,
          "sqlite-backup",
        );
        assert.strictEqual(phase2Rebacked.copiedVia, "raw-main-file-only");
        assert.deepStrictEqual(phase2Rebacked.recopiedVia, ["vacuum-into", "sqlite-backup"]);

        const directDigestComparison = compareDatabaseContentDigests(
          phase2.sourceContentDigest,
          yield* computeDatabaseContentDigest(phase2Rebacked.path),
        );
        assert.isFalse(directDigestComparison.matches);
        assert.deepStrictEqual(
          directDigestComparison.mismatchedTables.map((t) => t.table),
          ["chief_coordination_supervisors"],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses path aliases, existing destinations, missing/corrupt sources, and flags missing-file and unexpected-wal-sidecar",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mig-hist-safety-" });

        const sourcePath = path.join(dir, "source-main.sqlite");
        const sourceFixture = yield* generateMigrationHistoryFixture("main-123", sourcePath);
        const originalSourceBytes = yield* fs.readFile(sourcePath);

        // 1. Direct same-path copy refusal leaves source intact.
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(
            copySqliteDatabaseConsistently(sourcePath, sourcePath, "sqlite-backup"),
          ),
          "sqlite-backup",
        );
        assert.strictEqual(Buffer.compare(yield* fs.readFile(sourcePath), originalSourceBytes), 0);

        // 2. Symlink alias refusal (both directions) leaves source intact.
        const symlinkPath = path.join(dir, "alias-source.sqlite");
        yield* fs.symlink(sourcePath, symlinkPath);
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(
            copySqliteDatabaseConsistently(sourcePath, symlinkPath, "sqlite-backup"),
          ),
          "sqlite-backup",
        );
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(
            copySqliteDatabaseConsistently(symlinkPath, sourcePath, "vacuum-into"),
          ),
          "vacuum-into",
        );
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(
            recopySqliteDatabase(
              { path: sourcePath, copiedVia: "sqlite-backup" },
              symlinkPath,
              "vacuum-into",
            ),
          ),
          "vacuum-into",
        );
        assert.strictEqual(Buffer.compare(yield* fs.readFile(sourcePath), originalSourceBytes), 0);

        // 3. Existing destination & exclusive (wx) reservation refusal leaves pre-existing files untouched.
        const sentinelPath = path.join(dir, "existing-sentinel.sqlite");
        const sentinelContent = new TextEncoder().encode("do-not-overwrite-sentinel");
        yield* fs.writeFile(sentinelPath, sentinelContent);

        assertFailedWithFixtureBackupError(
          yield* Effect.exit(generateMigrationHistoryFixture("fresh", sentinelPath)),
          "generate-fixture",
        );
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(generateMigrationHistoryFixture("main-123", sentinelPath)),
          "generate-fixture",
        );
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(
            copySqliteDatabaseConsistently(sourcePath, sentinelPath, "sqlite-backup"),
          ),
          "sqlite-backup",
        );
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(
            copySqliteDatabaseConsistently(sourcePath, sentinelPath, "vacuum-into"),
          ),
          "vacuum-into",
        );
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(
            recopySqliteDatabase(
              { path: sourcePath, copiedVia: "sqlite-backup" },
              sentinelPath,
              "vacuum-into",
            ),
          ),
          "vacuum-into",
        );
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(Effect.scoped(withUncheckpointedWalSource(sentinelPath))),
          "wal-source",
        );
        assert.strictEqual(Buffer.compare(yield* fs.readFile(sentinelPath), sentinelContent), 0);

        // Dangling symlink is rejected atomically by O_CREAT|O_EXCL (wx) even though fs.exists is false.
        const danglingTarget = path.join(dir, "dangling-target-missing.sqlite");
        const danglingLink = path.join(dir, "dangling-destination.sqlite");
        yield* fs.symlink(danglingTarget, danglingLink);
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(
            copySqliteDatabaseConsistently(sourcePath, danglingLink, "vacuum-into"),
          ),
          "vacuum-into",
        );
        assert.isFalse(yield* fs.exists(danglingTarget));

        // Concurrent writers racing for the same destination: exactly one wins the wx reservation.
        const racePath = path.join(dir, "concurrent-race.sqlite");
        const raceExits = yield* Effect.all(
          [
            Effect.exit(copySqliteDatabaseConsistently(sourcePath, racePath, "vacuum-into")),
            Effect.exit(copySqliteDatabaseConsistently(sourcePath, racePath, "vacuum-into")),
          ],
          { concurrency: "unbounded" },
        );
        const raceSuccesses = raceExits.filter(Exit.isSuccess);
        const raceFailures = raceExits.filter(Exit.isFailure);
        assert.strictEqual(raceSuccesses.length, 1);
        assert.strictEqual(raceFailures.length, 1);
        assertFailedWithFixtureBackupError(raceFailures[0]!, "vacuum-into");
        const raceCheck = yield* verifyFixtureCopyIntegrity({
          path: racePath,
          copiedVia: "vacuum-into",
          expectedContentDigest: sourceFixture.sourceContentDigest,
        });
        assert.isTrue(raceCheck.ok, `race winner integrity failed: ${raceCheck.issues.join(",")}`);

        // 4. Missing source and corrupt non-SQLite source fail with FixtureBackupError
        // and clean up the placeholder reserved for the failed destination.
        const missingSource = path.join(dir, "does-not-exist.sqlite");
        const outFromMissing = path.join(dir, "out-from-missing.sqlite");
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(computeDatabaseContentDigest(missingSource)),
          "content-digest",
        );
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(copySqliteDatabaseConsistently(missingSource, outFromMissing)),
          "content-digest",
        );
        assert.isFalse(yield* fs.exists(outFromMissing));

        const corruptSource = path.join(dir, "corrupt.sqlite");
        const outFromCorrupt = path.join(dir, "out-from-corrupt.sqlite");
        yield* fs.writeFile(corruptSource, new TextEncoder().encode("not a valid sqlite file"));
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(computeDatabaseContentDigest(corruptSource)),
          "content-digest",
        );
        assertFailedWithFixtureBackupError(
          yield* Effect.exit(copySqliteDatabaseConsistently(corruptSource, outFromCorrupt)),
          "content-digest",
        );
        assert.isFalse(yield* fs.exists(outFromCorrupt));

        // 5. verifyFixtureCopyIntegrity flags missing-file.
        const missingCheck = yield* verifyFixtureCopyIntegrity({
          path: missingSource,
          copiedVia: "sqlite-backup",
        });
        assert.isFalse(missingCheck.ok);
        assert.strictEqual(missingCheck.journalHeaderMode, "invalid");
        assert.deepStrictEqual(missingCheck.issues, ["missing-file"]);

        // 6. verifyFixtureCopyIntegrity flags unexpected-wal-sidecar on zero-byte fresh fixture
        // and on a rollback-mode consistent backup copy.
        const freshWithWalPath = path.join(dir, "fresh-with-wal.sqlite");
        yield* generateMigrationHistoryFixture("fresh", freshWithWalPath);
        yield* fs.writeFile(`${freshWithWalPath}-wal`, new TextEncoder().encode("stale-wal-bytes"));
        const freshWalCheck = yield* verifyFixtureCopyIntegrity({
          path: freshWithWalPath,
          copiedVia: "empty-file",
        });
        assert.isFalse(freshWalCheck.ok);
        assert.strictEqual(freshWalCheck.journalHeaderMode, "empty");
        assert.deepStrictEqual(freshWalCheck.issues, ["unexpected-wal-sidecar"]);

        const copyWithWalPath = path.join(dir, "copy-with-wal.sqlite");
        yield* copySqliteDatabaseConsistently(sourcePath, copyWithWalPath, "sqlite-backup");
        yield* fs.writeFile(`${copyWithWalPath}-wal`, new TextEncoder().encode("stray-wal-bytes"));
        const copyWalCheck = yield* verifyFixtureCopyIntegrity({
          path: copyWithWalPath,
          copiedVia: "sqlite-backup",
          expectedContentDigest: sourceFixture.sourceContentDigest,
        });
        assert.isFalse(copyWalCheck.ok);
        assert.strictEqual(copyWalCheck.journalHeaderMode, "rollback");
        assert.include(copyWalCheck.issues, "unexpected-wal-sidecar");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

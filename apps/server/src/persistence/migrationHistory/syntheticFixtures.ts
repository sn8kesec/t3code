// @effect-diagnostics nodeBuiltinImport:off - hashes fixture bytes with node:crypto and uses node:sqlite backup/read-only APIs.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import {
  ChiefCoordinationDecision,
  ChiefCoordinationRecord,
  EnvironmentId,
  NodeId,
  OrchestrationV2AppThreadJson,
  OrchestrationV2RuntimeRequestJson,
  ProjectId,
  ProviderInstanceId,
  ProviderTurnId,
  RuntimeRequestId,
  SupervisorReservation,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import Migration0124 from "../Migrations/124_ChiefCoordination.ts";
import Migration0125 from "../Migrations/125_SupervisorInterventions.ts";
import Migration0126 from "../Migrations/126_ChiefQuestionLifecycle.ts";
import Migration0127 from "../Migrations/127_ChiefQuestionEnrollment.ts";
import { migrationManifest, runMigrations } from "../Migrations.ts";

export const MIGRATION_HISTORY_FIXTURE_KINDS = [
  "fresh",
  "main-123",
  "candidate-129",
  "old-.22",
  "old-.23",
  "partial",
  "future",
  "unknown",
  "wal-uncheckpointed",
] as const;

export type MigrationHistoryFixtureKind = (typeof MIGRATION_HISTORY_FIXTURE_KINDS)[number];

export type MigrationLedgerEntry = readonly [id: number, name: string];

export type MigrationHistoryVerificationStatus = "verified" | "source-commit-unverified";

export type ConsistentFixtureCopyMethod = "empty-file" | "sqlite-backup" | "vacuum-into";

export type SqliteBackupMethod = Exclude<ConsistentFixtureCopyMethod, "empty-file">;

export type FixtureCopyMethod = ConsistentFixtureCopyMethod | "raw-main-file-only";

export interface TableContentDigest {
  readonly table: string;
  readonly columns: ReadonlyArray<string>;
  readonly rowCount: number;
  readonly sha256: string;
}

export interface DatabaseContentDigest {
  readonly tables: ReadonlyArray<TableContentDigest>;
  readonly digest: string;
}

export interface TableContentMismatch {
  readonly table: string;
  readonly expectedRowCount: number;
  readonly actualRowCount: number;
  readonly expectedSha256: string;
  readonly actualSha256: string;
}

export interface DatabaseContentComparison {
  readonly matches: boolean;
  readonly missingTables: ReadonlyArray<string>;
  readonly extraTables: ReadonlyArray<string>;
  readonly mismatchedTables: ReadonlyArray<TableContentMismatch>;
}

export interface SchemaObjectFingerprint {
  readonly type: string;
  readonly name: string;
  readonly tblName: string;
  readonly sha256: string;
}

export interface DatabaseSchemaFingerprint {
  readonly objectCount: number;
  readonly tableCount: number;
  readonly indexCount: number;
  readonly triggerCount: number;
  readonly objects: ReadonlyArray<SchemaObjectFingerprint>;
  readonly digest: string;
}

export type FixtureCopyIntegrityIssue =
  | "missing-file"
  | "untrusted-copy-provenance"
  | "empty-file-provenance-mismatch"
  | "wal-mode-without-sidecar"
  | "unexpected-wal-sidecar"
  | "stale-wal-omitted"
  | "content-digest-mismatch"
  | "integrity-check-failed"
  | "foreign-key-check-failed";

export interface FixtureCopyIntegrityResult {
  readonly ok: boolean;
  readonly path: string;
  readonly copiedVia: FixtureCopyMethod | undefined;
  readonly journalHeaderMode: "empty" | "rollback" | "wal" | "invalid";
  readonly issues: ReadonlyArray<FixtureCopyIntegrityIssue>;
  readonly contentComparison?: DatabaseContentComparison | undefined;
}

export interface MigrationHistoryFixtureSpec {
  readonly kind: MigrationHistoryFixtureKind;
  readonly description: string;
  readonly sourceCommit: string | null;
  readonly verification: MigrationHistoryVerificationStatus;
  readonly verificationNote: string;
  readonly expectedLedger: ReadonlyArray<MigrationLedgerEntry>;
}

export interface GeneratedMigrationHistoryFixture {
  readonly kind: MigrationHistoryFixtureKind;
  readonly path: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly copiedVia: ConsistentFixtureCopyMethod;
  /** Digest computed on the staging/source database before copying to `path`. */
  readonly sourceContentDigest: DatabaseContentDigest;
  /** Digest computed on the materialized copy at `path` (verified equal to `sourceContentDigest`). */
  readonly contentDigest: DatabaseContentDigest;
  readonly ledger: ReadonlyArray<MigrationLedgerEntry>;
  readonly verification: MigrationHistoryVerificationStatus;
  readonly sourceCommit: string | null;
}

export interface TrackedDatabaseCopy {
  readonly path: string;
  /** Original capture method from the source database; subsequent re-copies never overwrite this. */
  readonly copiedVia: FixtureCopyMethod;
  readonly recopiedVia: ReadonlyArray<SqliteBackupMethod>;
  readonly byteLength: number;
  readonly sha256: string;
  readonly sourceContentDigest?: DatabaseContentDigest | undefined;
  readonly contentDigest: DatabaseContentDigest;
}

export interface UncheckpointedWalSource {
  readonly dbPath: string;
  readonly walPath: string;
  readonly mainFileSha256AtCheckpoint: string;
  readonly baseContentDigest: DatabaseContentDigest;
  readonly readLedger: () => Effect.Effect<ReadonlyArray<MigrationLedgerEntry>, SqlError>;
  readonly commitWalOnlySupervisorRow: () => Effect.Effect<
    {
      readonly walByteLength: number;
      readonly mainFileSha256: string;
      readonly sourceContentDigest: DatabaseContentDigest;
    },
    FixtureBackupError | SqlError | PlatformError
  >;
  readonly commitWalOnlyColumnChange: () => Effect.Effect<
    {
      readonly walByteLength: number;
      readonly mainFileSha256: string;
      readonly sourceContentDigest: DatabaseContentDigest;
    },
    FixtureBackupError | SqlError | PlatformError
  >;
}

export class FixtureBackupError extends Schema.TaggedError<
  FixtureBackupError,
  { readonly brand: unique symbol }
>()("FixtureBackupError", {
  operation: Schema.Literals([
    "sqlite-backup",
    "vacuum-into",
    "content-digest",
    "schema-fingerprint",
    "generate-fixture",
    "wal-source",
  ]),
  sourcePath: Schema.String,
  destinationPath: Schema.optionalKey(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.destinationPath === undefined
      ? `Failed during ${this.operation} on ${this.sourcePath}.`
      : `Failed during ${this.operation} from ${this.sourcePath} to ${this.destinationPath}.`;
  }
}

const SHARED_PREFIX_LEDGER: ReadonlyArray<MigrationLedgerEntry> = migrationManifest.filter(
  ([id]) => id <= 122,
);

const CANDIDATE_129_LEDGER: ReadonlyArray<MigrationLedgerEntry> = migrationManifest.filter(
  ([id]) => id <= 129,
);

const OLD_CHIEF_TAIL_LEDGER: ReadonlyArray<MigrationLedgerEntry> = [
  [123, "ChiefCoordination"],
  [124, "SupervisorInterventions"],
  [125, "ChiefQuestionLifecycle"],
  [126, "ChiefQuestionEnrollment"],
];

const FUTURE_MIGRATION_ENTRY: MigrationLedgerEntry = [130, "FutureSyntheticMigration"];
const UNKNOWN_MIGRATION_ENTRY: MigrationLedgerEntry = [123, "UnknownSiteMigration"];

/** Pinned independent per-object schema fingerprints for the verified history variants.
 * Any edit to existing migration DDL changes these digests and fails the pin assertion. */
export const VERIFIED_SCHEMA_FINGERPRINTS = {
  "main-123": {
    objectCount: 234,
    tableCount: 74,
    indexCount: 147,
    triggerCount: 13,
    digest: "4d126818d5bb583d45b52558cb4d7be6223c6805b90389e998e4f127aed72669",
  },
  "candidate-129": {
    objectCount: 243,
    tableCount: 80,
    indexCount: 150,
    triggerCount: 13,
    digest: "e492060eafa390443ce0a49345d7567b641f74b08dcc47136f43e0b52e978e4f",
  },
  "old-.22": {
    objectCount: 235,
    tableCount: 78,
    indexCount: 146,
    triggerCount: 11,
    digest: "9010208704a04f2412bfd86f3ae7499c8b1d61eebee194cae47e84dc564d019d",
  },
} as const;

export const MIGRATION_HISTORY_FIXTURE_SPECS: Readonly<
  Record<MigrationHistoryFixtureKind, MigrationHistoryFixtureSpec>
> = {
  fresh: {
    kind: "fresh",
    description: "Empty 0-byte SQLite file with no schema or migration ledger.",
    sourceCommit: null,
    verification: "verified",
    verificationNote: "Synthetic empty file representing an uninitialized database.",
    expectedLedger: [],
  },
  "main-123": {
    kind: "main-123",
    description: "Migrated through origin/main (1..123, ending at 123_ProjectAssociations).",
    sourceCommit: "edc2edb382bfe945c6f20ae2fb14e65a119a5489",
    verification: "verified",
    verificationNote:
      "Verified against origin/main (edc2edb3): migrations 1..123 are byte-identical to HEAD 1..123.",
    expectedLedger: migrationManifest.filter(([id]) => id <= 123),
  },
  "candidate-129": {
    kind: "candidate-129",
    description:
      "Migrated through the 76377aba candidate sequence (1..129: 123 ProjectAssociations, 124..127 Chief, 128..129 Supervisor).",
    sourceCommit: "76377abaca8157fe2cf79d7dccdd0c6f0664b8fe",
    verification: "verified",
    verificationNote:
      "Uses the repository's real runMigrations({ toMigrationInclusive: 129 }) sequence at 76377aba.",
    expectedLedger: CANDIDATE_129_LEDGER,
  },
  "old-.22": {
    kind: "old-.22",
    description:
      "Installed 0.1.13-native-review.22 old ledger (1..122 plus 123..126 Chief, no ProjectAssociations) with .22-era rows.",
    sourceCommit: "622c6d48e9e818a7d3d3c84f814010c0c13ff328",
    verification: "verified",
    verificationNote:
      "Pinned via PR #38 and git commit 622c6d48 (feat/chief-question-enrollment); 123..126 DDL is byte-identical to candidate 124..127.",
    expectedLedger: [...SHARED_PREFIX_LEDGER, ...OLD_CHIEF_TAIL_LEDGER],
  },
  "old-.23": {
    kind: "old-.23",
    description:
      "Installed 0.1.13-native-review.23 old ledger (1..122 plus 123..126 Chief, no ProjectAssociations) with .23-era answer-recording rows.",
    sourceCommit: "775705b8a9a9",
    verification: "source-commit-unverified",
    verificationNote:
      "Compiled 1..126 ledger and 123..126 DDL verified read-only from /Applications/Agents.app (0.1.13-native-review.23, package.json t3codeCommitHash 775705b8a9a9); commit 775705b8a9a9 is absent from local git history and remote tags, so the source commit is unverified.",
    expectedLedger: [...SHARED_PREFIX_LEDGER, ...OLD_CHIEF_TAIL_LEDGER],
  },
  partial: {
    kind: "partial",
    description:
      "Candidate sequence stopped mid-migration at 125_SupervisorInterventions (missing 126..129).",
    sourceCommit: "76377abaca8157fe2cf79d7dccdd0c6f0664b8fe",
    verification: "verified",
    verificationNote: "Uses the repository's real runMigrations({ toMigrationInclusive: 125 }).",
    expectedLedger: migrationManifest.filter(([id]) => id <= 125),
  },
  future: {
    kind: "future",
    description: "Candidate sequence (1..129) plus an unknown future migration 130.",
    sourceCommit: null,
    verification: "verified",
    verificationNote:
      "Synthetic future history built on candidate 1..129 with migration 130_FutureSyntheticMigration.",
    expectedLedger: [...CANDIDATE_129_LEDGER, FUTURE_MIGRATION_ENTRY],
  },
  unknown: {
    kind: "unknown",
    description:
      "Shared prefix (1..122) plus an unrecognized migration 123_UnknownSiteMigration with unknown DDL.",
    sourceCommit: null,
    verification: "verified",
    verificationNote:
      "Synthetic unknown history with both an unrecognized ledger name and unrecognized table/index DDL.",
    expectedLedger: [...SHARED_PREFIX_LEDGER, UNKNOWN_MIGRATION_ENTRY],
  },
  "wal-uncheckpointed": {
    kind: "wal-uncheckpointed",
    description:
      "WAL-mode candidate-129 base with an uncheckpointed Supervisor row and added column on chief_coordination_supervisors, captured via SQLite backup.",
    sourceCommit: "76377abaca8157fe2cf79d7dccdd0c6f0664b8fe",
    verification: "verified",
    verificationNote:
      "Reproduces Coordination Lead's uncheckpointed WAL Supervisor row and column-change regression, captured through SQLite's backup API.",
    expectedLedger: CANDIDATE_129_LEDGER,
  },
};

const MIGRATION_CREATED_AT = "2026-01-01 00:00:00";
const EPOCH_ISO = "2026-01-01T00:00:00.000Z";
const BASE_MS = 1767225600000;
const SQLITE_HEADER_MAGIC = "SQLite format 3\0";

export const SYNTHETIC_FIXTURE_DATA = {
  environmentId: EnvironmentId.make("env-synthetic-fixture"),
  ownerSubject: "desktop-bootstrap",
  epochIso: EPOCH_ISO,
  baseTimestampMs: BASE_MS,
  projects: {
    alpha: ProjectId.make("proj-synthetic-alpha"),
    beta: ProjectId.make("proj-synthetic-beta"),
    deleted: ProjectId.make("proj-synthetic-deleted"),
  },
  threads: {
    chief: ThreadId.make("thread-synthetic-chief"),
    leadAlpha: ThreadId.make("thread-synthetic-lead-alpha"),
    workerAlpha: ThreadId.make("thread-synthetic-worker-alpha"),
    leadBeta: ThreadId.make("thread-synthetic-lead-beta"),
  },
  inboxEntries: {
    readFirstId: 101,
    readSecondId: 102,
    unreadOpenId: 103,
  },
  requests: {
    answeredId: "req-synthetic-answered-1",
    openId: "req-synthetic-open-1",
    pendingAckId: "req-synthetic-pending-ack-1",
    outsideCardId: "req-synthetic-outside-card-1",
    unroutedId: "req-synthetic-unrouted-1",
  },
  runtimeQuestionIds: {
    answered: "rt-q-answered-1",
    open: "rt-q-open-1",
    outsideCard: "rt-q-outside-card-1",
  },
  interventionId: "intervention-synthetic-open-1",
  walSupervisor: {
    sessionId: "supervisor-synthetic-wal-only-1",
    addedColumnName: "wal_probe_note",
    addedColumnValue: "committed-in-wal-not-checkpointed",
  },
} as const;

const encodeThreadPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const encodeRuntimeRequestPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJson),
);
const encodeQuestionJson = Schema.encodeEffect(
  Schema.fromJsonString(ChiefCoordinationRecord.fields.question),
);
const encodeDecisionJson = Schema.encodeEffect(Schema.fromJsonString(ChiefCoordinationDecision));
const encodeRecordJson = Schema.encodeEffect(Schema.fromJsonString(ChiefCoordinationRecord));
const encodeReservationJson = Schema.encodeEffect(Schema.fromJsonString(SupervisorReservation));
const encodeUnknownJsonSync = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const ANSWERED_QUESTION: ChiefCoordinationRecord["question"] = {
  question: "Should the synthetic alpha release keep the default retry limit?",
  recommendation: "Approve",
  consequence: "Keeps retry handling bounded across synthetic rehearsals.",
  waitingOnAnswer: "Alpha Lead waits before freezing the synthetic configuration.",
  choices: ["Approve", "Raise limit"],
  runtimeQuestion: {
    id: SYNTHETIC_FIXTURE_DATA.runtimeQuestionIds.answered,
    values: ["approve", "raise_limit"],
  },
};

const ANSWERED_DECISION: ChiefCoordinationDecision = {
  choice: "Approve",
  decidedBy: { kind: "user", subject: SYNTHETIC_FIXTURE_DATA.ownerSubject },
};

const OPEN_QUESTION: ChiefCoordinationRecord["question"] = {
  question: "Which synthetic storage mode should alpha use for the dry run?",
  recommendation: "Isolated copy",
  consequence: "Determines where the synthetic verification fixture writes test rows.",
  waitingOnAnswer: "Alpha worker waits before starting the synthetic rehearsal.",
  choices: ["Isolated copy", "In-memory only"],
  runtimeQuestion: {
    id: SYNTHETIC_FIXTURE_DATA.runtimeQuestionIds.open,
    values: ["isolated_copy", "in_memory_only"],
  },
};

const PENDING_ACK_QUESTION: ChiefCoordinationRecord["question"] = {
  question: "Defer synthetic telemetry export until the rehearsal finishes?",
  recommendation: "Defer",
  consequence: "Avoids emitting synthetic counters during offline verification.",
  waitingOnAnswer: "Alpha Lead waits for acknowledgement delivery.",
  choices: ["Defer", "Export now"],
};

const PENDING_ACK_DECISION: ChiefCoordinationDecision = {
  choice: "Defer",
  decidedBy: { kind: "user", subject: SYNTHETIC_FIXTURE_DATA.ownerSubject },
};

const OUTSIDE_CARD_QUESTION: ChiefCoordinationRecord["question"] = {
  question: "Proceed with the synthetic branch check after the lint pass?",
  recommendation: "Proceed",
  consequence: "Allows the synthetic thread to continue after an out-of-card answer.",
  waitingOnAnswer: "Alpha worker waits for confirmation.",
  choices: ["Proceed", "Hold"],
  runtimeQuestion: {
    id: SYNTHETIC_FIXTURE_DATA.runtimeQuestionIds.outsideCard,
    values: ["proceed", "hold"],
  },
};

const OUTSIDE_CARD_DECISION: ChiefCoordinationDecision = {
  choice: "Proceed",
  decidedBy: { kind: "user", subject: "thread-response" },
};

const OPEN_SUPERVISOR_RESERVATION: SupervisorReservation = {
  interventionId: SYNTHETIC_FIXTURE_DATA.interventionId,
  environmentId: SYNTHETIC_FIXTURE_DATA.environmentId,
  projectId: SYNTHETIC_FIXTURE_DATA.projects.alpha,
  leadThreadId: SYNTHETIC_FIXTURE_DATA.threads.leadAlpha,
  expiresAtMs: BASE_MS + 3_600_000,
};

const FutureSyntheticMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE synthetic_future_state (
      id TEXT PRIMARY KEY NOT NULL,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json))
    )
  `;
});

const UnknownSiteMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE unknown_site_extension (
      extension_key TEXT PRIMARY KEY NOT NULL,
      value_text TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX unknown_site_inbox_marker
    ON chief_inbox_entries (posted_at)
  `;
});

const runMigrator = Migrator.make({});

const oldChiefMigrationsLoader = Migrator.fromRecord({
  "123_ChiefCoordination": Migration0124,
  "124_SupervisorInterventions": Migration0125,
  "125_ChiefQuestionLifecycle": Migration0126,
  "126_ChiefQuestionEnrollment": Migration0127,
});

const futureMigrationLoader = Migrator.fromRecord({
  "130_FutureSyntheticMigration": FutureSyntheticMigration,
});

const unknownMigrationLoader = Migrator.fromRecord({
  "123_UnknownSiteMigration": UnknownSiteMigration,
});

const makeOutboxRecordJson = Effect.fn("migrationHistory.makeOutboxRecordJson")(function* (input: {
  readonly requestId: string;
  readonly originThreadId: ThreadId;
  readonly question: ChiefCoordinationRecord["question"];
  readonly decision: ChiefCoordinationDecision | null;
  readonly state: ChiefCoordinationRecord["state"];
}) {
  return yield* encodeRecordJson({
    originEnvironmentId: SYNTHETIC_FIXTURE_DATA.environmentId,
    requestId: input.requestId,
    projectId: SYNTHETIC_FIXTURE_DATA.projects.alpha,
    originThreadId: input.originThreadId,
    leadThreadId: SYNTHETIC_FIXTURE_DATA.threads.leadAlpha,
    chiefThreadId: SYNTHETIC_FIXTURE_DATA.threads.chief,
    question: input.question,
    decision: input.decision,
    state: input.state,
    deliveryBlocked: false,
  });
});

const normalizeMigrationTimestamps = Effect.fn("migrationHistory.normalizeMigrationTimestamps")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    // Normalize wall-clock timestamps written by Effect's migrator and 055_OrchestrationV2.
    yield* sql`UPDATE effect_sql_migrations SET created_at = ${MIGRATION_CREATED_AT}`;
    yield* sql`UPDATE orchestration_v2_projection_metadata SET updated_at = ${EPOCH_ISO}`;
  },
);

const applyHistoryMigrations = Effect.fn("migrationHistory.applyHistoryMigrations")(function* (
  kind: Exclude<MigrationHistoryFixtureKind, "fresh" | "wal-uncheckpointed">,
) {
  switch (kind) {
    case "main-123":
      yield* runMigrations({ toMigrationInclusive: 123 });
      break;
    case "candidate-129":
      yield* runMigrations({ toMigrationInclusive: 129 });
      break;
    case "old-.22":
    case "old-.23":
      yield* runMigrations({ toMigrationInclusive: 122 });
      yield* runMigrator({ loader: oldChiefMigrationsLoader });
      break;
    case "partial":
      yield* runMigrations({ toMigrationInclusive: 125 });
      break;
    case "future":
      yield* runMigrations({ toMigrationInclusive: 129 });
      yield* runMigrator({ loader: futureMigrationLoader });
      break;
    case "unknown":
      yield* runMigrations({ toMigrationInclusive: 122 });
      yield* runMigrator({ loader: unknownMigrationLoader });
      break;
  }
  yield* normalizeMigrationTimestamps();
});

const seedCoreApplicationRows = Effect.fn("migrationHistory.seedCoreApplicationRows")(function* (
  kind: Exclude<MigrationHistoryFixtureKind, "fresh">,
) {
  const sql = yield* SqlClient.SqlClient;
  const {
    projects,
    threads,
    inboxEntries,
    requests,
    runtimeQuestionIds,
    epochIso,
    baseTimestampMs,
  } = SYNTHETIC_FIXTURE_DATA;
  const epochDateTime = DateTime.makeUnsafe(epochIso);
  const codexInstanceId = ProviderInstanceId.make("codex");

  const projectRows: Array<readonly [ProjectId, string, string | null]> = [
    [projects.alpha, "Synthetic Alpha", null],
    [projects.beta, "Synthetic Beta", null],
  ];
  if (kind === "old-.22") {
    projectRows.push([projects.deleted, "Synthetic Deleted", "2026-01-01T00:02:00.000Z"]);
  }

  for (const [projectId, title, deletedAt] of projectRows) {
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
      ) VALUES (
        ${projectId}, ${title}, ${`/synthetic/${projectId}`}, '[]',
        ${epochIso}, ${epochIso}, ${deletedAt}
      )
    `;
  }

  const threadRows: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly runtimeMode: "auto" | "full-access";
    readonly createdBy: "user" | "agent";
    readonly creationSource: "web" | "mcp";
  }> = [
    {
      threadId: threads.chief,
      projectId: projects.beta,
      title: "Chief",
      runtimeMode: "full-access",
      createdBy: "user",
      creationSource: "web",
    },
    {
      threadId: threads.leadAlpha,
      projectId: projects.alpha,
      title: "Alpha Lead",
      runtimeMode: "auto",
      createdBy: "user",
      creationSource: "web",
    },
    {
      threadId: threads.workerAlpha,
      projectId: projects.alpha,
      title: "Alpha Worker",
      runtimeMode: "auto",
      createdBy: "agent",
      creationSource: "mcp",
    },
    {
      threadId: threads.leadBeta,
      projectId: projects.beta,
      title: "Beta Lead",
      runtimeMode: "auto",
      createdBy: "user",
      creationSource: "web",
    },
  ];

  for (const thread of threadRows) {
    const payloadJson = yield* encodeThreadPayload({
      createdBy: thread.createdBy,
      creationSource: thread.creationSource,
      id: thread.threadId,
      projectId: thread.projectId,
      title: thread.title,
      providerInstanceId: codexInstanceId,
      modelSelection: {
        instanceId: codexInstanceId,
        model: "gpt-6.2-sol",
      },
      runtimeMode: thread.runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: thread.threadId,
      },
      forkedFrom: null,
      createdAt: epochDateTime,
      updatedAt: epochDateTime,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${thread.threadId}, ${thread.projectId}, ${thread.title}, 'codex', ${thread.runtimeMode},
        'default', ${epochIso}, ${epochIso}, ${payloadJson}
      )
    `;
  }

  yield* sql`
    INSERT INTO project_leads (project_id, lead_thread_id, state, revision)
    VALUES
      (${projects.alpha}, ${threads.leadAlpha}, 'bound', 1),
      (${projects.beta}, ${threads.leadBeta}, 'bound', 1)
  `;

  yield* sql`
    INSERT INTO project_lead_workers (position, project_id, thread_id, launched_by_thread_id)
    VALUES (1, ${projects.alpha}, ${threads.workerAlpha}, ${threads.leadAlpha})
  `;

  const runtimeRequests: ReadonlyArray<{
    readonly id: string;
    readonly threadId: ThreadId;
    readonly status: "pending" | "resolved";
    readonly createdAt: string;
    readonly resolvedAt: string | null;
    readonly answers?: Readonly<Record<string, unknown>> | undefined;
  }> = [
    {
      id: requests.answeredId,
      threadId: threads.leadAlpha,
      status: "resolved",
      createdAt: "2026-01-01T00:01:00.000Z",
      resolvedAt: "2026-01-01T00:05:00.000Z",
      answers: { [runtimeQuestionIds.answered]: "approve" },
    },
    {
      id: requests.openId,
      threadId: threads.workerAlpha,
      status: "pending",
      createdAt: "2026-01-01T00:06:00.000Z",
      resolvedAt: null,
    },
    {
      id: requests.outsideCardId,
      threadId: threads.workerAlpha,
      status: "resolved",
      createdAt: "2026-01-01T00:08:00.000Z",
      resolvedAt: "2026-01-01T00:10:00.000Z",
      answers: { [runtimeQuestionIds.outsideCard]: "proceed" },
    },
    {
      id: requests.unroutedId,
      threadId: threads.leadBeta,
      status: "pending",
      createdAt: "2026-01-01T00:09:00.000Z",
      resolvedAt: null,
    },
  ];

  for (const req of runtimeRequests) {
    const nodeId = NodeId.make(`node-${req.id}`);
    const providerTurnId = ProviderTurnId.make(`turn-${req.id}`);
    const payloadJson = yield* encodeRuntimeRequestPayload({
      id: RuntimeRequestId.make(req.id),
      nodeId,
      providerTurnId,
      nativeRequestRef: null,
      kind: "user_input",
      status: req.status,
      responseCapability: { type: "message" },
      createdAt: DateTime.makeUnsafe(req.createdAt),
      resolvedAt: req.resolvedAt === null ? null : DateTime.makeUnsafe(req.resolvedAt),
      ...(req.answers === undefined ? {} : { answers: { ...req.answers } }),
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_runtime_requests (
        runtime_request_id, thread_id, node_id, provider_turn_id, kind, status,
        created_at, resolved_at, payload_json
      ) VALUES (
        ${req.id}, ${req.threadId}, ${nodeId}, ${providerTurnId},
        'user_input', ${req.status}, ${req.createdAt}, ${req.resolvedAt}, ${payloadJson}
      )
    `;
  }

  yield* sql`
    INSERT INTO chief_inbox_designation (singleton, thread_id)
    VALUES (1, ${threads.chief})
  `;

  yield* sql`
    INSERT INTO chief_inbox_entries (
      id, chief_thread_id, sender_thread_id, sender_title, posted_at, text, read_at_ms
    ) VALUES
      (
        ${inboxEntries.readFirstId}, ${threads.chief}, ${threads.leadAlpha}, 'Alpha Lead',
        '2026-01-01T00:03:00.000Z', 'Synthetic milestone status: build green on alpha.',
        ${baseTimestampMs + 300_000}
      ),
      (
        ${inboxEntries.readSecondId}, ${threads.chief}, ${threads.leadBeta}, 'Beta Lead',
        '2026-01-01T00:04:00.000Z', 'Synthetic verification note: beta checks passed.',
        ${baseTimestampMs + 600_000}
      ),
      (
        ${inboxEntries.unreadOpenId}, ${threads.chief}, ${threads.leadAlpha}, 'Alpha Lead',
        '2026-01-01T00:07:00.000Z', 'Synthetic open handoff: awaiting owner decision on alpha.',
        NULL
      )
  `;
});

const seedChiefCoordinationRows = Effect.fn("migrationHistory.seedChiefCoordinationRows")(
  function* (kind: Exclude<MigrationHistoryFixtureKind, "fresh" | "main-123" | "unknown">) {
    const sql = yield* SqlClient.SqlClient;
    const { environmentId, projects, threads, requests, baseTimestampMs } = SYNTHETIC_FIXTURE_DATA;
    const hasEnrollmentColumn = kind !== "partial";
    const hasLifecycleSchema = kind !== "partial";

    if (hasEnrollmentColumn) {
      yield* sql`
        INSERT INTO chief_coordination_enrollments (project_id, enabled, questions_enabled)
        VALUES (${projects.alpha}, 0, 1)
      `;
      if (kind === "old-.22") {
        // Pre-124cdbb9 builds did not delete the enrollment row when a project was deleted.
        yield* sql`
          INSERT INTO chief_coordination_enrollments (project_id, enabled, questions_enabled)
          VALUES (${projects.deleted}, 0, 1)
        `;
      }
    } else {
      yield* sql`
        INSERT INTO chief_coordination_enrollments (project_id, enabled)
        VALUES (${projects.alpha}, 1)
      `;
    }

    const answeredQuestionJson = yield* encodeQuestionJson(ANSWERED_QUESTION);
    const answeredDecisionJson = yield* encodeDecisionJson(ANSWERED_DECISION);
    const openQuestionJson = yield* encodeQuestionJson(OPEN_QUESTION);
    const pendingAckQuestionJson = yield* encodeQuestionJson(PENDING_ACK_QUESTION);
    const pendingAckDecisionJson = yield* encodeDecisionJson(PENDING_ACK_DECISION);
    const outsideCardQuestionJson = yield* encodeQuestionJson(OUTSIDE_CARD_QUESTION);
    const outsideCardDecisionJson = yield* encodeDecisionJson(OUTSIDE_CARD_DECISION);

    yield* sql`
      INSERT INTO chief_coordination_questions (
        origin_environment_id, request_id, project_id, origin_thread_id,
        lead_thread_id, chief_thread_id, question_json, created_at_ms,
        decision_json, acknowledged_at_ms
      ) VALUES
        (
          ${environmentId}, ${requests.answeredId}, ${projects.alpha}, ${threads.leadAlpha},
          ${threads.leadAlpha}, ${threads.chief}, ${answeredQuestionJson},
          ${baseTimestampMs + 60_000}, ${answeredDecisionJson},
          ${baseTimestampMs + 360_000}
        ),
        (
          ${environmentId}, ${requests.openId}, ${projects.alpha}, ${threads.workerAlpha},
          ${threads.leadAlpha}, ${threads.chief}, ${openQuestionJson},
          ${baseTimestampMs + 360_000}, NULL, NULL
        ),
        (
          ${environmentId}, ${requests.pendingAckId}, ${projects.alpha}, ${threads.leadAlpha},
          ${threads.leadAlpha}, ${threads.chief}, ${pendingAckQuestionJson},
          ${baseTimestampMs + 420_000}, ${pendingAckDecisionJson}, NULL
        )
    `;

    if (hasLifecycleSchema) {
      if (kind === "old-.22") {
        // .22 dismissed out-of-card answers without recording a decision.
        yield* sql`
          INSERT INTO chief_coordination_questions (
            origin_environment_id, request_id, project_id, origin_thread_id,
            lead_thread_id, chief_thread_id, question_json, created_at_ms,
            decision_json, acknowledged_at_ms, dismissed_at_ms
          ) VALUES (
            ${environmentId}, ${requests.outsideCardId}, ${projects.alpha}, ${threads.workerAlpha},
            ${threads.leadAlpha}, ${threads.chief}, ${outsideCardQuestionJson},
            ${baseTimestampMs + 480_000}, NULL, NULL, ${baseTimestampMs + 600_000}
          )
        `;
      } else {
        // .23+ records out-of-card runtime answers and acknowledges them.
        yield* sql`
          INSERT INTO chief_coordination_questions (
            origin_environment_id, request_id, project_id, origin_thread_id,
            lead_thread_id, chief_thread_id, question_json, created_at_ms,
            decision_json, acknowledged_at_ms, dismissed_at_ms
          ) VALUES (
            ${environmentId}, ${requests.outsideCardId}, ${projects.alpha}, ${threads.workerAlpha},
            ${threads.leadAlpha}, ${threads.chief}, ${outsideCardQuestionJson},
            ${baseTimestampMs + 480_000}, ${outsideCardDecisionJson},
            ${baseTimestampMs + 600_000}, NULL
          )
        `;
      }
    }

    const answeredOpenedPayload = yield* makeOutboxRecordJson({
      requestId: requests.answeredId,
      originThreadId: threads.leadAlpha,
      question: ANSWERED_QUESTION,
      decision: null,
      state: "open",
    });
    const answeredDecisionPayload = yield* makeOutboxRecordJson({
      requestId: requests.answeredId,
      originThreadId: threads.leadAlpha,
      question: ANSWERED_QUESTION,
      decision: ANSWERED_DECISION,
      state: "answered",
    });
    const answeredResolvedPayload = yield* makeOutboxRecordJson({
      requestId: requests.answeredId,
      originThreadId: threads.leadAlpha,
      question: ANSWERED_QUESTION,
      decision: ANSWERED_DECISION,
      state: "resolved",
    });
    const openPayload = yield* makeOutboxRecordJson({
      requestId: requests.openId,
      originThreadId: threads.workerAlpha,
      question: OPEN_QUESTION,
      decision: null,
      state: "open",
    });
    const pendingAckOpenedPayload = yield* makeOutboxRecordJson({
      requestId: requests.pendingAckId,
      originThreadId: threads.leadAlpha,
      question: PENDING_ACK_QUESTION,
      decision: null,
      state: "open",
    });
    const pendingAckPayload = yield* makeOutboxRecordJson({
      requestId: requests.pendingAckId,
      originThreadId: threads.leadAlpha,
      question: PENDING_ACK_QUESTION,
      decision: PENDING_ACK_DECISION,
      state: "answered",
    });
    const reservationJson = yield* encodeReservationJson(OPEN_SUPERVISOR_RESERVATION);

    yield* sql`
      INSERT INTO chief_coordination_outbox (
        origin_environment_id, request_id, destination_environment_id, destination_key,
        kind, payload_json, created_at_ms, available_at_ms, attempts,
        delivered_at_ms, cancelled_at_ms
      ) VALUES
        (
          ${environmentId}, ${requests.answeredId}, ${environmentId}, ${threads.chief},
          'question-opened', ${answeredOpenedPayload},
          ${baseTimestampMs + 60_000}, ${baseTimestampMs + 60_000}, 1,
          ${baseTimestampMs + 65_000}, NULL
        ),
        (
          ${environmentId}, ${requests.answeredId}, ${environmentId}, ${threads.leadAlpha},
          'question-answered', ${answeredDecisionPayload},
          ${baseTimestampMs + 300_000}, ${baseTimestampMs + 300_000}, 1,
          ${baseTimestampMs + 360_000}, NULL
        ),
        (
          ${environmentId}, ${requests.answeredId}, ${environmentId}, ${threads.chief},
          'question-resolved', ${answeredResolvedPayload},
          ${baseTimestampMs + 360_000}, ${baseTimestampMs + 360_000}, 1,
          ${baseTimestampMs + 365_000}, NULL
        ),
        (
          ${environmentId}, ${requests.openId}, ${environmentId}, ${threads.chief},
          'question-opened', ${openPayload},
          ${baseTimestampMs + 360_000}, ${baseTimestampMs + 360_000}, 0,
          NULL, NULL
        ),
        (
          ${environmentId}, ${requests.pendingAckId}, ${environmentId}, ${threads.chief},
          'question-opened', ${pendingAckOpenedPayload},
          ${baseTimestampMs + 420_000}, ${baseTimestampMs + 420_000}, 1,
          ${baseTimestampMs + 425_000}, NULL
        ),
        (
          ${environmentId}, ${requests.pendingAckId}, ${environmentId}, ${threads.leadAlpha},
          'question-answered', ${pendingAckPayload},
          ${baseTimestampMs + 450_000}, ${baseTimestampMs + 480_000}, 1,
          NULL, NULL
        ),
        (
          ${environmentId}, ${OPEN_SUPERVISOR_RESERVATION.interventionId}, ${environmentId},
          ${OPEN_SUPERVISOR_RESERVATION.leadThreadId}, 'supervisor-nudge', ${reservationJson},
          ${baseTimestampMs + 500_000}, ${baseTimestampMs + 500_000}, 0,
          NULL, NULL
        )
    `;

    if (hasLifecycleSchema) {
      const outsideOpenedPayload = yield* makeOutboxRecordJson({
        requestId: requests.outsideCardId,
        originThreadId: threads.workerAlpha,
        question: OUTSIDE_CARD_QUESTION,
        decision: null,
        state: "open",
      });
      if (kind === "old-.22") {
        yield* sql`
          INSERT INTO chief_coordination_outbox (
            origin_environment_id, request_id, destination_environment_id, destination_key,
            kind, payload_json, created_at_ms, available_at_ms, attempts,
            delivered_at_ms, cancelled_at_ms
          ) VALUES (
            ${environmentId}, ${requests.outsideCardId}, ${environmentId}, ${threads.chief},
            'question-opened', ${outsideOpenedPayload},
            ${baseTimestampMs + 480_000}, ${baseTimestampMs + 480_000}, 0,
            NULL, ${baseTimestampMs + 600_000}
          )
        `;
      } else {
        const outsideAnsweredPayload = yield* makeOutboxRecordJson({
          requestId: requests.outsideCardId,
          originThreadId: threads.workerAlpha,
          question: OUTSIDE_CARD_QUESTION,
          decision: OUTSIDE_CARD_DECISION,
          state: "answered",
        });
        const outsideResolvedPayload = yield* makeOutboxRecordJson({
          requestId: requests.outsideCardId,
          originThreadId: threads.workerAlpha,
          question: OUTSIDE_CARD_QUESTION,
          decision: OUTSIDE_CARD_DECISION,
          state: "resolved",
        });
        yield* sql`
          INSERT INTO chief_coordination_outbox (
            origin_environment_id, request_id, destination_environment_id, destination_key,
            kind, payload_json, created_at_ms, available_at_ms, attempts,
            delivered_at_ms, cancelled_at_ms
          ) VALUES
            (
              ${environmentId}, ${requests.outsideCardId}, ${environmentId}, ${threads.chief},
              'question-opened', ${outsideOpenedPayload},
              ${baseTimestampMs + 480_000}, ${baseTimestampMs + 480_000}, 1,
              ${baseTimestampMs + 485_000}, NULL
            ),
            (
              ${environmentId}, ${requests.outsideCardId}, ${environmentId}, ${threads.workerAlpha},
              'question-answered', ${outsideAnsweredPayload},
              ${baseTimestampMs + 600_000}, ${baseTimestampMs + 600_000}, 1,
              ${baseTimestampMs + 600_000}, NULL
            ),
            (
              ${environmentId}, ${requests.outsideCardId}, ${environmentId}, ${threads.chief},
              'question-resolved', ${outsideResolvedPayload},
              ${baseTimestampMs + 600_000}, ${baseTimestampMs + 600_000}, 1,
              ${baseTimestampMs + 605_000}, NULL
            )
        `;
      }

      yield* sql`
        INSERT INTO chief_coordination_unrouted_requests (request_id)
        VALUES (${requests.unroutedId})
      `;
    }

    yield* sql`
      INSERT INTO chief_coordination_interventions (
        environment_id, intervention_id, reservation_json, expires_at_ms, state, accepted_at_ms
      ) VALUES (
        ${OPEN_SUPERVISOR_RESERVATION.environmentId},
        ${OPEN_SUPERVISOR_RESERVATION.interventionId},
        ${reservationJson},
        ${OPEN_SUPERVISOR_RESERVATION.expiresAtMs},
        'pending',
        NULL
      )
    `;

    if (kind === "future") {
      yield* sql`
        INSERT INTO synthetic_future_state (id, payload_json)
        VALUES ('future-marker-1', '{"version":130}')
      `;
    }
  },
);

const readRecordedLedger = Effect.fn("migrationHistory.readRecordedLedger")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return [] as ReadonlyArray<MigrationLedgerEntry>;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const hashBytes = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const hashText = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const encodeCanonicalCell = (value: unknown): ReadonlyArray<string> => {
  if (value === null || value === undefined) return ["null"];
  if (typeof value === "bigint") return ["int", value.toString()];
  if (typeof value === "number") return ["real", Object.is(value, -0) ? "-0" : String(value)];
  if (typeof value === "string") return ["text", value];
  if (value instanceof Uint8Array || ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return ["blob", Buffer.from(view).toString("base64")];
  }
  return ["other", String(value)];
};

const resolveCanonicalPath = Effect.fn("migrationHistory.resolveCanonicalPath")(function* (
  targetPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolute = path.resolve(targetPath);
  const direct = yield* fs.realPath(absolute).pipe(Effect.orElseSucceed(() => null));
  if (direct !== null) return direct;

  const parentReal = yield* fs
    .realPath(path.dirname(absolute))
    .pipe(Effect.orElseSucceed(() => null));
  return parentReal === null ? absolute : path.join(parentReal, path.basename(absolute));
});

const reserveDestinationFile = Effect.fn("migrationHistory.reserveDestinationFile")(function* (
  operation: FixtureBackupError["operation"],
  sourcePath: string,
  destinationPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(destinationPath), { recursive: true });
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = `${destinationPath}${suffix}`;
    if (yield* fs.exists(sidecar)) {
      return yield* new FixtureBackupError({
        operation,
        sourcePath,
        destinationPath,
        cause: new Error(`Refused to write next to existing sidecar file: ${sidecar}`),
      });
    }
  }
  // Exclusively create the destination (O_CREAT | O_EXCL) so existing or racing targets fail atomically.
  yield* Effect.scoped(fs.open(destinationPath, { flag: "wx" })).pipe(
    Effect.mapError(
      (cause) =>
        new FixtureBackupError({
          operation,
          sourcePath,
          destinationPath,
          cause,
        }),
    ),
  );
});

const withReservedDestination = Effect.fn("migrationHistory.withReservedDestination")(function* <
  A,
  E,
  R,
>(
  operation: FixtureBackupError["operation"],
  sourcePath: string,
  destinationPath: string,
  use: Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* reserveDestinationFile(operation, sourcePath, destinationPath);
  return yield* use.pipe(
    Effect.onError(() => fs.remove(destinationPath, { force: true }).pipe(Effect.ignore)),
  );
});

const assertDistinctSourceAndDestination = Effect.fn(
  "migrationHistory.assertDistinctSourceAndDestination",
)(function* (
  operation: FixtureBackupError["operation"],
  sourcePath: string,
  destinationPath: string,
) {
  const sourceReal = yield* resolveCanonicalPath(sourcePath);
  const destinationReal = yield* resolveCanonicalPath(destinationPath);
  if (sourceReal === destinationReal) {
    return yield* new FixtureBackupError({
      operation,
      sourcePath,
      destinationPath,
      cause: new Error(
        `Refused to copy database onto itself: source and destination resolve to ${sourceReal}`,
      ),
    });
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecarReal = yield* resolveCanonicalPath(`${sourcePath}${suffix}`);
    if (sidecarReal === destinationReal) {
      return yield* new FixtureBackupError({
        operation,
        sourcePath,
        destinationPath,
        cause: new Error(
          `Refused to overwrite source sidecar: destination resolves to ${sidecarReal}`,
        ),
      });
    }
  }
});

const readDatabaseContentDigestSync = (dbPath: string): DatabaseContentDigest => {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const tableRows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_stat*' ORDER BY name ASC",
      )
      .all();

    const tables: Array<TableContentDigest> = [];
    for (const tableRow of tableRows) {
      const table = String(tableRow.name);
      const escapedTable = table.replaceAll('"', '""');
      const columnRows = db.prepare(`PRAGMA table_xinfo("${escapedTable}")`).all();
      const columns = columnRows
        .filter((col) => Number(col.hidden) !== 1)
        .map((col) => String(col.name));
      const selectColumns = columns.map((col) => `"${col.replaceAll('"', '""')}"`).join(", ");

      const statement = db.prepare(`SELECT ${selectColumns} FROM "${escapedTable}"`);
      statement.setReadBigInts(true);
      statement.setReturnArrays(true);
      const rawRows = statement.all() as unknown as ReadonlyArray<ReadonlyArray<unknown>>;

      const canonicalRows = rawRows
        .map((row) => encodeUnknownJsonSync(row.map(encodeCanonicalCell)))
        .toSorted(compareCodeUnits);

      const sha256 = hashText(
        encodeUnknownJsonSync({
          table,
          columns,
          rowCount: canonicalRows.length,
          rows: canonicalRows,
        }),
      );
      tables.push({
        table,
        columns,
        rowCount: canonicalRows.length,
        sha256,
      });
    }

    return {
      tables,
      digest: hashText(encodeUnknownJsonSync(tables)),
    };
  } finally {
    try {
      db.close();
    } catch {
      // Read-only handle has nothing to flush.
    }
  }
};

const readDatabaseSchemaFingerprintSync = (dbPath: string): DatabaseSchemaFingerprint => {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY type ASC, name ASC",
      )
      .all();
    const objects: Array<SchemaObjectFingerprint> = [];
    let tableCount = 0;
    let indexCount = 0;
    let triggerCount = 0;

    for (const row of rows) {
      const type = String(row.type);
      const name = String(row.name);
      const tblName = String(row.tbl_name);
      const sqlText = row.sql === null || row.sql === undefined ? null : String(row.sql);
      if (type === "table") tableCount++;
      else if (type === "index") indexCount++;
      else if (type === "trigger") triggerCount++;

      objects.push({
        type,
        name,
        tblName,
        sha256: hashText(encodeUnknownJsonSync({ type, name, tblName, sql: sqlText })),
      });
    }

    return {
      objectCount: objects.length,
      tableCount,
      indexCount,
      triggerCount,
      objects,
      digest: hashText(encodeUnknownJsonSync(objects)),
    };
  } finally {
    try {
      db.close();
    } catch {
      // Read-only handle has nothing to flush.
    }
  }
};

/** Compute an independent per-object schema fingerprint (tables, indexes, triggers) read-only. */
export const computeDatabaseSchemaFingerprint = Effect.fn(
  "migrationHistory.computeDatabaseSchemaFingerprint",
)(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(dbPath).pipe(
    Effect.mapError(
      (cause) =>
        new FixtureBackupError({
          operation: "schema-fingerprint",
          sourcePath: dbPath,
          cause,
        }),
    ),
  );
  if (bytes.byteLength === 0) {
    return {
      objectCount: 0,
      tableCount: 0,
      indexCount: 0,
      triggerCount: 0,
      objects: [],
      digest: hashText("[]"),
    } satisfies DatabaseSchemaFingerprint;
  }
  return yield* Effect.try({
    try: () => readDatabaseSchemaFingerprintSync(dbPath),
    catch: (cause) =>
      new FixtureBackupError({
        operation: "schema-fingerprint",
        sourcePath: dbPath,
        cause,
      }),
  });
});

/** Compute a deterministic per-table content digest (row count + columns + canonical row content)
 * through a read-only SQLite connection so committed WAL frames are included. */
export const computeDatabaseContentDigest = Effect.fn(
  "migrationHistory.computeDatabaseContentDigest",
)(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(dbPath).pipe(
    Effect.mapError(
      (cause) =>
        new FixtureBackupError({
          operation: "content-digest",
          sourcePath: dbPath,
          cause,
        }),
    ),
  );
  if (bytes.byteLength === 0) {
    return {
      tables: [],
      digest: hashText("[]"),
    } satisfies DatabaseContentDigest;
  }
  return yield* Effect.try({
    try: () => readDatabaseContentDigestSync(dbPath),
    catch: (cause) =>
      new FixtureBackupError({
        operation: "content-digest",
        sourcePath: dbPath,
        cause,
      }),
  });
});

/** Compare an expected source content digest against a copy's content digest. */
export const compareDatabaseContentDigests = (
  expected: DatabaseContentDigest,
  actual: DatabaseContentDigest,
): DatabaseContentComparison => {
  const expectedByTable = new Map(expected.tables.map((t) => [t.table, t]));
  const actualByTable = new Map(actual.tables.map((t) => [t.table, t]));

  const missingTables: Array<string> = [];
  const extraTables: Array<string> = [];
  const mismatchedTables: Array<TableContentMismatch> = [];

  for (const [table, expectedTable] of expectedByTable) {
    const actualTable = actualByTable.get(table);
    if (actualTable === undefined) {
      missingTables.push(table);
      continue;
    }
    if (
      actualTable.rowCount !== expectedTable.rowCount ||
      actualTable.sha256 !== expectedTable.sha256
    ) {
      mismatchedTables.push({
        table,
        expectedRowCount: expectedTable.rowCount,
        actualRowCount: actualTable.rowCount,
        expectedSha256: expectedTable.sha256,
        actualSha256: actualTable.sha256,
      });
    }
  }

  for (const table of actualByTable.keys()) {
    if (!expectedByTable.has(table)) {
      extraTables.push(table);
    }
  }

  return {
    matches:
      expected.digest === actual.digest &&
      missingTables.length === 0 &&
      extraTables.length === 0 &&
      mismatchedTables.length === 0,
    missingTables,
    extraTables,
    mismatchedTables,
  };
};

const runSqliteCopyIntoReservedDestination = Effect.fn(
  "migrationHistory.runSqliteCopyIntoReservedDestination",
)(function* (sourcePath: string, destinationPath: string, method: SqliteBackupMethod) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (method === "vacuum-into") {
    // VACUUM INTO requires an absent output path; stage inside a private mkdtemp dir and write into the reserved file.
    yield* Effect.gen(function* () {
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mig-vacuum-" });
      const tempCopyPath = path.join(tempDir, "vacuum.sqlite");
      yield* Effect.try({
        try: () => {
          const reader = new NodeSqlite.DatabaseSync(sourcePath, { readOnly: true });
          try {
            reader.prepare("VACUUM INTO ?").run(tempCopyPath);
          } finally {
            reader.close();
          }
        },
        catch: (cause) =>
          new FixtureBackupError({
            operation: method,
            sourcePath,
            destinationPath,
            cause,
          }),
      });
      const bytes = yield* fs.readFile(tempCopyPath);
      yield* fs.writeFile(destinationPath, bytes);
    }).pipe(Effect.scoped);
    return;
  }

  yield* Effect.tryPromise({
    try: async () => {
      const reader = new NodeSqlite.DatabaseSync(sourcePath, { readOnly: true });
      try {
        await NodeSqlite.backup(reader, destinationPath);
      } finally {
        reader.close();
      }

      // Finalize WAL header bytes to rollback journal mode and canonicalize page layout.
      const copy = new NodeSqlite.DatabaseSync(destinationPath);
      try {
        copy.exec("PRAGMA journal_mode = DELETE;");
        copy.exec("VACUUM;");
      } finally {
        copy.close();
      }
    },
    catch: (cause) =>
      new FixtureBackupError({
        operation: method,
        sourcePath,
        destinationPath,
        cause,
      }),
  });
});

const copySqliteIntoReservedDestination = Effect.fn(
  "migrationHistory.copySqliteIntoReservedDestination",
)(function* (sourcePath: string, destinationPath: string, method: SqliteBackupMethod) {
  const fs = yield* FileSystem.FileSystem;
  const sourceContentDigest = yield* computeDatabaseContentDigest(sourcePath);
  yield* runSqliteCopyIntoReservedDestination(sourcePath, destinationPath, method);

  const bytes = yield* fs.readFile(destinationPath);
  const contentDigest = yield* computeDatabaseContentDigest(destinationPath);
  const comparison = compareDatabaseContentDigests(sourceContentDigest, contentDigest);
  if (!comparison.matches) {
    return yield* new FixtureBackupError({
      operation: method,
      sourcePath,
      destinationPath,
      cause: new Error(
        `Copied database content digest diverged from source (${comparison.mismatchedTables.map((t) => t.table).join(", ") || "table set mismatch"}).`,
      ),
    });
  }

  return {
    path: destinationPath,
    copiedVia: method,
    recopiedVia: [],
    byteLength: bytes.byteLength,
    sha256: hashBytes(bytes),
    sourceContentDigest,
    contentDigest,
  } satisfies TrackedDatabaseCopy;
});

/** Capture a consistent copy directly from a source SQLite database (`sqlite-backup` or `vacuum-into`),
 * recording the original capture method and verifying the copy matches the source's content digest. */
export const copySqliteDatabaseConsistently = Effect.fn(
  "migrationHistory.copySqliteDatabaseConsistently",
)(function* (
  sourcePath: string,
  destinationPath: string,
  method: SqliteBackupMethod = "sqlite-backup",
) {
  yield* assertDistinctSourceAndDestination(method, sourcePath, destinationPath);
  return yield* withReservedDestination(
    method,
    sourcePath,
    destinationPath,
    copySqliteIntoReservedDestination(sourcePath, destinationPath, method),
  );
});

/** Re-copy an existing database copy through SQLite backup or VACUUM INTO while preserving the
 * original capture's `copiedVia` provenance so an unsafe copy can never be upgraded. */
export const recopySqliteDatabase = Effect.fn("migrationHistory.recopySqliteDatabase")(function* (
  priorCopy: {
    readonly path: string;
    readonly copiedVia: FixtureCopyMethod;
    readonly recopiedVia?: ReadonlyArray<SqliteBackupMethod> | undefined;
    readonly sourceContentDigest?: DatabaseContentDigest | undefined;
  },
  destinationPath: string,
  method: SqliteBackupMethod,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* assertDistinctSourceAndDestination(method, priorCopy.path, destinationPath);
  return yield* withReservedDestination(
    method,
    priorCopy.path,
    destinationPath,
    Effect.gen(function* () {
      yield* runSqliteCopyIntoReservedDestination(priorCopy.path, destinationPath, method);
      const bytes = yield* fs.readFile(destinationPath);
      const contentDigest = yield* computeDatabaseContentDigest(destinationPath);
      return {
        path: destinationPath,
        // Never overwrite the original capture provenance on a later copy step.
        copiedVia: priorCopy.copiedVia,
        recopiedVia: [...(priorCopy.recopiedVia ?? []), method],
        byteLength: bytes.byteLength,
        sha256: hashBytes(bytes),
        sourceContentDigest: priorCopy.sourceContentDigest,
        contentDigest,
      } satisfies TrackedDatabaseCopy;
    }),
  );
});

/** Create a scoped WAL-mode candidate-129 database with autocheckpointing disabled.
 * Callers can commit a WAL-only Supervisor row and then a WAL-only column change without
 * checkpointing, while keeping the writer open so SQLite retains the -wal file. */
export const withUncheckpointedWalSource = Effect.fn(
  "migrationHistory.withUncheckpointedWalSource",
)(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* reserveDestinationFile("wal-source", dbPath, dbPath);

  // Keep the writer connection open for the caller's scope so SQLite retains the uncheckpointed WAL.
  const sqlContext = yield* Layer.build(NodeSqliteClient.layer({ filename: dbPath }));
  const sql = Context.get(sqlContext, SqlClient.SqlClient);
  yield* sql`PRAGMA foreign_keys = ON;`;
  yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
  yield* sql`PRAGMA journal_mode = WAL;`;
  yield* sql`PRAGMA wal_autocheckpoint = 0;`;
  yield* sql`PRAGMA synchronous = FULL;`;
  yield* sql`PRAGMA temp_store = MEMORY;`;

  yield* applyHistoryMigrations("candidate-129").pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );
  yield* seedCoreApplicationRows("candidate-129").pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );
  yield* seedChiefCoordinationRows("candidate-129").pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );

  // Flush the candidate-129 base into the main file so subsequent WAL writes diverge from it.
  yield* sql`PRAGMA wal_checkpoint(TRUNCATE);`;
  const mainFileSha256AtCheckpoint = hashBytes(yield* fs.readFile(dbPath));
  const baseContentDigest = yield* computeDatabaseContentDigest(dbPath);
  const walPath = `${dbPath}-wal`;

  const readLedger = Effect.fn("migrationHistory.walSource.readLedger")(function* () {
    return yield* readRecordedLedger().pipe(Effect.provideService(SqlClient.SqlClient, sql));
  });

  const readWalState = Effect.gen(function* () {
    const walStat = yield* fs.stat(walPath);
    const mainFileSha256 = hashBytes(yield* fs.readFile(dbPath));
    const sourceContentDigest = yield* computeDatabaseContentDigest(dbPath).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    );
    return {
      walByteLength: Number(walStat.size),
      mainFileSha256,
      sourceContentDigest,
    };
  });

  const commitWalOnlySupervisorRow = Effect.fn("migrationHistory.commitWalOnlySupervisorRow")(
    function* () {
      const { walSupervisor, baseTimestampMs } = SYNTHETIC_FIXTURE_DATA;
      yield* sql`
          INSERT INTO chief_coordination_supervisors (
            session_id, swept_at_ms, degraded_since_ms, recovered_at_ms
          ) VALUES (
            ${walSupervisor.sessionId}, ${baseTimestampMs + 720_000}, NULL, NULL
          )
        `;
      return yield* readWalState;
    },
  );

  const commitWalOnlyColumnChange = Effect.fn("migrationHistory.commitWalOnlyColumnChange")(
    function* () {
      const { walSupervisor } = SYNTHETIC_FIXTURE_DATA;
      yield* sql`ALTER TABLE chief_coordination_supervisors ADD COLUMN wal_probe_note TEXT`;
      yield* sql`
          UPDATE chief_coordination_supervisors
          SET wal_probe_note = ${walSupervisor.addedColumnValue}
          WHERE session_id = ${walSupervisor.sessionId}
        `;
      return yield* readWalState;
    },
  );

  return {
    dbPath,
    walPath,
    mainFileSha256AtCheckpoint,
    baseContentDigest,
    readLedger,
    commitWalOnlySupervisorRow,
    commitWalOnlyColumnChange,
  } satisfies UncheckpointedWalSource;
});

const TRUSTED_CONSISTENT_COPY_METHODS: ReadonlySet<string> = new Set<ConsistentFixtureCopyMethod>([
  "empty-file",
  "sqlite-backup",
  "vacuum-into",
]);

/** Verify that a fixture copy has consistent original capture provenance, is not a raw main-file
 * copy of a WAL-mode database, passes read-only SQLite integrity/FK checks, and (when supplied)
 * matches the source's per-table canonical content digest. */
export const verifyFixtureCopyIntegrity = Effect.fn("migrationHistory.verifyFixtureCopyIntegrity")(
  function* (input: {
    readonly path: string;
    readonly copiedVia: FixtureCopyMethod | undefined;
    readonly expectedContentDigest?: DatabaseContentDigest | undefined;
    readonly sourcePath?: string | undefined;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const issues: Array<FixtureCopyIntegrityIssue> = [];

    if (input.copiedVia === undefined || !TRUSTED_CONSISTENT_COPY_METHODS.has(input.copiedVia)) {
      issues.push("untrusted-copy-provenance");
    }

    if (!(yield* fs.exists(input.path))) {
      issues.push("missing-file");
      return {
        ok: false,
        path: input.path,
        copiedVia: input.copiedVia,
        journalHeaderMode: "invalid",
        issues,
      } satisfies FixtureCopyIntegrityResult;
    }

    const walPath = `${input.path}-wal`;
    const hasWalSidecar = yield* fs.exists(walPath);
    const walSidecarSize = hasWalSidecar ? Number((yield* fs.stat(walPath)).size) : 0;

    const bytes = yield* fs.readFile(input.path);
    if (bytes.byteLength === 0) {
      if (input.copiedVia !== "empty-file") {
        issues.push("empty-file-provenance-mismatch");
      }
      if (walSidecarSize > 0) {
        issues.push("unexpected-wal-sidecar");
      }
      let contentComparison: DatabaseContentComparison | undefined;
      if (input.expectedContentDigest !== undefined) {
        const actual = yield* computeDatabaseContentDigest(input.path);
        contentComparison = compareDatabaseContentDigests(input.expectedContentDigest, actual);
        if (!contentComparison.matches) {
          issues.push("content-digest-mismatch");
        }
      }
      return {
        ok: issues.length === 0,
        path: input.path,
        copiedVia: input.copiedVia,
        journalHeaderMode: "empty",
        issues,
        contentComparison,
      } satisfies FixtureCopyIntegrityResult;
    }

    if (input.copiedVia === "empty-file") {
      issues.push("empty-file-provenance-mismatch");
    }

    if (
      bytes.byteLength < 100 ||
      Buffer.from(bytes.subarray(0, 16)).toString("utf8") !== SQLITE_HEADER_MAGIC
    ) {
      issues.push("integrity-check-failed");
      return {
        ok: false,
        path: input.path,
        copiedVia: input.copiedVia,
        journalHeaderMode: "invalid",
        issues,
      } satisfies FixtureCopyIntegrityResult;
    }

    const writeVersion = bytes[18];
    const readVersion = bytes[19];

    let journalHeaderMode: FixtureCopyIntegrityResult["journalHeaderMode"];
    if (writeVersion === 2 || readVersion === 2) {
      journalHeaderMode = "wal";
      if (!hasWalSidecar || walSidecarSize === 0) {
        issues.push("wal-mode-without-sidecar");
      } else if (input.copiedVia === "sqlite-backup" || input.copiedVia === "vacuum-into") {
        issues.push("unexpected-wal-sidecar");
      }
    } else if (writeVersion === 1 && readVersion === 1) {
      journalHeaderMode = "rollback";
      if (walSidecarSize > 0) {
        issues.push("unexpected-wal-sidecar");
      }
    } else {
      journalHeaderMode = "invalid";
      issues.push("integrity-check-failed");
    }

    if (input.sourcePath !== undefined && (!hasWalSidecar || walSidecarSize === 0)) {
      const sourceWalPath = `${input.sourcePath}-wal`;
      if (
        (yield* fs.exists(sourceWalPath)) &&
        Number((yield* fs.stat(sourceWalPath)).size) > 0 &&
        (yield* fs.exists(input.sourcePath))
      ) {
        const sourceMainBytes = yield* fs.readFile(input.sourcePath);
        if (Buffer.compare(bytes, sourceMainBytes) === 0) {
          issues.push("stale-wal-omitted");
        }
      }
    }

    yield* Effect.sync(() => {
      let db: NodeSqlite.DatabaseSync | undefined;
      try {
        db = new NodeSqlite.DatabaseSync(input.path, { readOnly: true });
        const integrityRows = db.prepare("PRAGMA integrity_check").all();
        if (integrityRows.length !== 1 || integrityRows[0]?.integrity_check !== "ok") {
          issues.push("integrity-check-failed");
        }
        const fkRows = db.prepare("PRAGMA foreign_key_check").all();
        if (fkRows.length > 0) {
          issues.push("foreign-key-check-failed");
        }
      } catch {
        issues.push("integrity-check-failed");
      } finally {
        try {
          db?.close();
        } catch {
          // Read-only handle has nothing to flush.
        }
      }
    });

    let contentComparison: DatabaseContentComparison | undefined;
    if (input.expectedContentDigest !== undefined) {
      const actualDigest = yield* computeDatabaseContentDigest(input.path).pipe(
        Effect.catchTags({
          FixtureBackupError: () => Effect.succeed(null),
        }),
      );
      if (actualDigest === null) {
        issues.push("content-digest-mismatch");
      } else {
        contentComparison = compareDatabaseContentDigests(
          input.expectedContentDigest,
          actualDigest,
        );
        if (!contentComparison.matches) {
          issues.push("content-digest-mismatch");
        }
      }
    }

    return {
      ok: issues.length === 0,
      path: input.path,
      copiedVia: input.copiedVia,
      journalHeaderMode,
      issues,
      contentComparison,
    } satisfies FixtureCopyIntegrityResult;
  },
);

/** Generate a single deterministic synthetic SQLite fixture for a known or divergent history. */
export const generateMigrationHistoryFixture = Effect.fn(
  "migrationHistory.generateSyntheticFixture",
)(function* (kind: MigrationHistoryFixtureKind, outputPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spec = MIGRATION_HISTORY_FIXTURE_SPECS[kind];

  return yield* withReservedDestination(
    "generate-fixture",
    outputPath,
    outputPath,
    Effect.gen(function* () {
      if (kind === "fresh") {
        const contentDigest = yield* computeDatabaseContentDigest(outputPath);
        return {
          kind,
          path: outputPath,
          byteLength: 0,
          sha256: hashBytes(new Uint8Array(0)),
          copiedVia: "empty-file",
          sourceContentDigest: contentDigest,
          contentDigest,
          ledger: [],
          verification: spec.verification,
          sourceCommit: spec.sourceCommit,
        } satisfies GeneratedMigrationHistoryFixture;
      }

      return yield* Effect.gen(function* () {
        const stagingDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mig-stage-" });
        const stagingPath = path.join(stagingDir, `${kind}.staging.sqlite`);

        let ledger: ReadonlyArray<MigrationLedgerEntry>;
        if (kind === "wal-uncheckpointed") {
          const walSource = yield* withUncheckpointedWalSource(stagingPath);
          yield* walSource.commitWalOnlySupervisorRow();
          yield* walSource.commitWalOnlyColumnChange();
          ledger = yield* walSource.readLedger();
          const copy = yield* copySqliteIntoReservedDestination(
            walSource.dbPath,
            outputPath,
            "sqlite-backup",
          );
          return {
            kind,
            path: outputPath,
            byteLength: copy.byteLength,
            sha256: copy.sha256,
            copiedVia: "sqlite-backup",
            sourceContentDigest: copy.sourceContentDigest!,
            contentDigest: copy.contentDigest,
            ledger,
            verification: spec.verification,
            sourceCommit: spec.sourceCommit,
          } satisfies GeneratedMigrationHistoryFixture;
        }

        ledger = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA foreign_keys = ON;`;
          yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
          yield* sql`PRAGMA journal_mode = DELETE;`;
          yield* sql`PRAGMA synchronous = FULL;`;
          yield* sql`PRAGMA temp_store = MEMORY;`;

          yield* applyHistoryMigrations(kind);
          yield* seedCoreApplicationRows(kind);
          if (kind !== "main-123" && kind !== "unknown") {
            yield* seedChiefCoordinationRows(kind);
          } else if (kind === "unknown") {
            yield* sql`
              INSERT INTO unknown_site_extension (extension_key, value_text)
              VALUES ('site-marker', 'unknown-variant')
            `;
          }

          return yield* readRecordedLedger();
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: stagingPath })), Effect.scoped);

        const copy = yield* copySqliteIntoReservedDestination(
          stagingPath,
          outputPath,
          "sqlite-backup",
        );
        return {
          kind,
          path: outputPath,
          byteLength: copy.byteLength,
          sha256: copy.sha256,
          copiedVia: "sqlite-backup",
          sourceContentDigest: copy.sourceContentDigest!,
          contentDigest: copy.contentDigest,
          ledger,
          verification: spec.verification,
          sourceCommit: spec.sourceCommit,
        } satisfies GeneratedMigrationHistoryFixture;
      }).pipe(Effect.scoped);
    }),
  );
});

/** Generate all synthetic migration history fixtures into a target directory. */
export const generateAllMigrationHistoryFixtures = Effect.fn(
  "migrationHistory.generateAllSyntheticFixtures",
)(function* (outputDirectory: string) {
  const path = yield* Path.Path;
  const fixtures: Array<GeneratedMigrationHistoryFixture> = [];
  for (const kind of MIGRATION_HISTORY_FIXTURE_KINDS) {
    const filePath = path.join(outputDirectory, `${kind}.sqlite`);
    fixtures.push(yield* generateMigrationHistoryFixture(kind, filePath));
  }
  return fixtures as ReadonlyArray<GeneratedMigrationHistoryFixture>;
});

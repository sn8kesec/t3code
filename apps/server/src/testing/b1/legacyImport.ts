// @effect-diagnostics nodeBuiltinImport:off - writes source snapshots synchronously with node:fs and node:sqlite.
// I1–I4 inputs: invented rows in the old-Chief schema (through migration 126), never real data.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as DateTime from "effect/DateTime";

export const OLD_CHIEF_SOURCE = {
  schemaCommit: "622c6d48e9e818a7d3d3c84f814010c0c13ff328",
  schemaFiles: [
    "apps/server/src/persistence/Migrations/122_ChiefInbox.ts:14-21",
    "apps/server/src/persistence/Migrations/123_ChiefCoordination.ts:14-26",
    "apps/server/src/persistence/Migrations/123_ChiefCoordination.ts:34-45",
    "apps/server/src/persistence/Migrations/124_SupervisorInterventions.ts:20",
    "apps/server/src/persistence/Migrations/125_ChiefQuestionLifecycle.ts:6",
  ],
  crossCheckCommit: "35fe89643b4b11b8c85e9ade5ed0471c19b043f1",
  crossCheckFiles: [
    "apps/server/src/persistence/SchemaManifest.old-chief-126.json",
    "apps/server/src/persistence/migrationHistory/syntheticFixtures.ts:286-293",
    "apps/server/src/persistence/migrationHistory/syntheticFixtures.ts:489-494",
  ],
  // Table SQL hashes from SchemaManifest.old-chief-126.json at the cross-check commit.
  tableSha256: {
    chief_inbox_entries: "cb37e62cff751591393300296d8712fd6878f817a4dcd366d60cf58603932c32",
    chief_coordination_questions:
      "3086020316ebcd1054d0f674b337a708efcd4ea674bfe69d1703827835707c83",
    chief_coordination_outbox: "4737b5bc430524eb03375d432d8871de9a4b843c1f6b970d86cd5081a6c26e7a",
  },
} as const;

// Statements copied byte for byte from the schema commit, in migration order.
const OLD_CHIEF_DDL = [
  `
    CREATE TABLE chief_inbox_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chief_thread_id TEXT NOT NULL,
      sender_thread_id TEXT NOT NULL,
      sender_title TEXT NOT NULL,
      posted_at TEXT NOT NULL,
      text TEXT NOT NULL CHECK (length(text) <= 8000),
      read_at_ms INTEGER
    )
  `,
  `
    CREATE TABLE chief_coordination_questions (
      origin_environment_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      origin_thread_id TEXT NOT NULL,
      lead_thread_id TEXT NOT NULL,
      chief_thread_id TEXT NOT NULL,
      question_json TEXT NOT NULL CHECK (json_valid(question_json)),
      created_at_ms INTEGER NOT NULL,
      decision_json TEXT CHECK (decision_json IS NULL OR json_valid(decision_json)),
      acknowledged_at_ms INTEGER CHECK (acknowledged_at_ms IS NULL OR decision_json IS NOT NULL),
      PRIMARY KEY (origin_environment_id, request_id)
    )
  `,
  `
    CREATE TABLE chief_coordination_outbox (
      origin_environment_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      destination_environment_id TEXT NOT NULL,
      destination_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      created_at_ms INTEGER NOT NULL,
      available_at_ms INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      delivered_at_ms INTEGER,
      PRIMARY KEY (origin_environment_id, request_id, destination_environment_id, destination_key, kind)
    )
  `,
  `
    ALTER TABLE chief_coordination_outbox ADD COLUMN cancelled_at_ms INTEGER
  `,
  `ALTER TABLE chief_coordination_questions ADD COLUMN dismissed_at_ms INTEGER`,
] as const;

export interface ChiefInboxEntryRow {
  readonly id: number;
  readonly chief_thread_id: string;
  readonly sender_thread_id: string;
  readonly sender_title: string;
  readonly posted_at: string;
  readonly text: string;
  readonly read_at_ms: number | null;
}

export interface ChiefQuestionRow {
  readonly origin_environment_id: string;
  readonly request_id: string;
  readonly project_id: string;
  readonly origin_thread_id: string;
  readonly lead_thread_id: string;
  readonly chief_thread_id: string;
  readonly question_json: string;
  readonly created_at_ms: number;
  readonly decision_json: string | null;
  readonly acknowledged_at_ms: number | null;
  readonly dismissed_at_ms: number | null;
}

export interface ChiefOutboxRow {
  readonly origin_environment_id: string;
  readonly request_id: string;
  readonly destination_environment_id: string;
  readonly destination_key: string;
  readonly kind: string;
  readonly payload_json: string;
  readonly created_at_ms: number;
  readonly available_at_ms: number;
  readonly attempts: number;
  readonly delivered_at_ms: number | null;
  readonly cancelled_at_ms: number | null;
}

export type OutboxKey = Pick<
  ChiefOutboxRow,
  "origin_environment_id" | "request_id" | "destination_environment_id" | "destination_key" | "kind"
>;

/** One source database plus what the importer is told about it; metadata is never a table row. */
export interface OldChiefSnapshot {
  readonly metadata: {
    readonly snapshotId: string;
    readonly sourceEnvironmentId: string;
    readonly chiefThreadId: string;
    readonly cursor: number;
    readonly provenOriginalTargets: ReadonlyArray<{
      readonly key: OutboxKey;
      readonly environmentId: string;
      readonly threadId: string;
    }>;
  };
  readonly inboxEntries: ReadonlyArray<ChiefInboxEntryRow>;
  readonly questions: ReadonlyArray<ChiefQuestionRow>;
  readonly outbox: ReadonlyArray<ChiefOutboxRow>;
}

export const LEGACY_IMPORT_COUNTS = {
  entries: 252,
  readEntries: 250,
  unreadEntryIds: [251, 252],
  cursor: 250,
  acknowledgedDecisions: 2,
  dismissals: 1,
  outboxRows: 7,
  deliveredOutboxRows: 2,
  cancelledOutboxRows: 1,
  openOutboxRows: 4,
  provenOpenOutboxRows: 1,
  i4RepeatedEntryId: 251,
  i4Entries: 254,
  i4UnreadEntries: 4,
  i4Inboxes: 3,
} as const;

const BASE_MS = 1767225600000;
const MINUTE_MS = 60_000;

const LEGACY_FIXTURE_IDS = {
  sourceEnvironmentId: "env-b1-legacy-source",
  otherSourceEnvironmentId: "env-b1-legacy-source-2",
  otherDestinationEnvironmentId: "env-b1-legacy-elsewhere",
  chiefThreadId: "thread-b1-legacy-chief",
  otherChiefThreadId: "thread-b1-legacy-chief-2",
  projectId: "proj-b1-legacy",
  origins: {
    a: { environmentId: "env-b1-origin-a", leadThreadId: "thread-b1-lead-a" },
    b: { environmentId: "env-b1-origin-b", leadThreadId: "thread-b1-lead-b" },
    c: { environmentId: "env-b1-origin-c", leadThreadId: "thread-b1-lead-c" },
  },
  requests: {
    acknowledgedA: "req-b1-acknowledged-a",
    acknowledgedB: "req-b1-acknowledged-b",
    dismissedC: "req-b1-dismissed-c",
    openA: "req-b1-open-a",
  },
} as const;

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const questionJson = (requestId: string) =>
  JSON.stringify({
    question: `Synthetic question for ${requestId}?`,
    recommendation: "Approve",
    consequence: "Synthetic fixture only.",
    waitingOnAnswer: "A synthetic Lead waits.",
    choices: ["Approve", "Hold"],
  });

const decisionJson = JSON.stringify({
  choice: "Approve",
  decidedBy: { kind: "user", subject: "desktop-bootstrap" },
});

// Mirrors the cross-check fixtures' record payload; the importer keys on columns, not this JSON.
const recordJson = (requestId: string, originEnvironmentId: string, state: string) =>
  JSON.stringify({
    originEnvironmentId,
    requestId,
    projectId: LEGACY_FIXTURE_IDS.projectId,
    chiefThreadId: LEGACY_FIXTURE_IDS.chiefThreadId,
    state,
    deliveryBlocked: false,
  });

const inboxEntry = (id: number, chiefThreadId: string): ChiefInboxEntryRow => {
  const postedMs = BASE_MS + id * MINUTE_MS;
  return {
    id,
    chief_thread_id: chiefThreadId,
    sender_thread_id: id % 2 === 0 ? "thread-b1-lead-a" : "thread-b1-lead-b",
    sender_title: id % 2 === 0 ? "Synthetic Lead A" : "Synthetic Lead B",
    posted_at: iso(postedMs),
    text: `Synthetic report ${id}.`,
    read_at_ms: id <= LEGACY_IMPORT_COUNTS.cursor ? postedMs + 30_000 : null,
  };
};

const question = (
  origin: (typeof LEGACY_FIXTURE_IDS.origins)[keyof typeof LEGACY_FIXTURE_IDS.origins],
  requestId: string,
  offsetMinutes: number,
  disposition: "acknowledged" | "dismissed",
): ChiefQuestionRow => {
  const createdMs = BASE_MS + offsetMinutes * MINUTE_MS;
  return {
    origin_environment_id: origin.environmentId,
    request_id: requestId,
    project_id: LEGACY_FIXTURE_IDS.projectId,
    origin_thread_id: origin.leadThreadId,
    lead_thread_id: origin.leadThreadId,
    chief_thread_id: LEGACY_FIXTURE_IDS.chiefThreadId,
    question_json: questionJson(requestId),
    created_at_ms: createdMs,
    // Old builds dismissed without recording a decision.
    decision_json: disposition === "acknowledged" ? decisionJson : null,
    acknowledged_at_ms: disposition === "acknowledged" ? createdMs + 5 * MINUTE_MS : null,
    dismissed_at_ms: disposition === "dismissed" ? createdMs + 5 * MINUTE_MS : null,
  };
};

const outbox = (
  key: OutboxKey,
  offsetMinutes: number,
  terminal: "delivered" | "cancelled" | "open",
): ChiefOutboxRow => {
  const createdMs = BASE_MS + offsetMinutes * MINUTE_MS;
  return {
    ...key,
    payload_json: recordJson(key.request_id, key.origin_environment_id, key.kind),
    created_at_ms: createdMs,
    available_at_ms: createdMs,
    attempts: terminal === "delivered" ? 1 : 0,
    delivered_at_ms: terminal === "delivered" ? createdMs + MINUTE_MS : null,
    cancelled_at_ms: terminal === "cancelled" ? createdMs + MINUTE_MS : null,
  };
};

/** I1's source: 252 entries, three dispositions and seven outbox rows. */
export const generateLegacySnapshot = (): OldChiefSnapshot => {
  const ids = LEGACY_FIXTURE_IDS;
  const { a, b, c } = ids.origins;
  const source = ids.sourceEnvironmentId;
  const chief = ids.chiefThreadId;
  const provenKey: OutboxKey = {
    origin_environment_id: a.environmentId,
    request_id: ids.requests.openA,
    destination_environment_id: source,
    destination_key: chief,
    kind: "question-opened",
  };
  return {
    metadata: {
      snapshotId: "i1",
      sourceEnvironmentId: source,
      chiefThreadId: chief,
      cursor: LEGACY_IMPORT_COUNTS.cursor,
      provenOriginalTargets: [{ key: provenKey, environmentId: source, threadId: chief }],
    },
    inboxEntries: Array.from({ length: LEGACY_IMPORT_COUNTS.entries }, (_, index) =>
      inboxEntry(index + 1, chief),
    ),
    questions: [
      question(a, ids.requests.acknowledgedA, 10, "acknowledged"),
      question(b, ids.requests.acknowledgedB, 20, "acknowledged"),
      question(c, ids.requests.dismissedC, 30, "dismissed"),
    ],
    outbox: [
      outbox(
        {
          origin_environment_id: a.environmentId,
          request_id: ids.requests.acknowledgedA,
          destination_environment_id: source,
          destination_key: chief,
          kind: "question-opened",
        },
        10,
        "delivered",
      ),
      // Differs from the first delivered row only in kind.
      outbox(
        {
          origin_environment_id: a.environmentId,
          request_id: ids.requests.acknowledgedA,
          destination_environment_id: source,
          destination_key: chief,
          kind: "question-resolved",
        },
        25,
        "delivered",
      ),
      outbox(
        {
          origin_environment_id: c.environmentId,
          request_id: ids.requests.dismissedC,
          destination_environment_id: source,
          destination_key: chief,
          kind: "question-opened",
        },
        30,
        "cancelled",
      ),
      outbox(provenKey, 40, "open"),
      // Differs from the proven row only in destination environment.
      outbox(
        { ...provenKey, destination_environment_id: ids.otherDestinationEnvironmentId },
        41,
        "open",
      ),
      // Differs from the first delivered row only in destination key.
      outbox(
        {
          origin_environment_id: a.environmentId,
          request_id: ids.requests.acknowledgedA,
          destination_environment_id: source,
          destination_key: a.leadThreadId,
          kind: "question-opened",
        },
        42,
        "open",
      ),
      // Differs from the proven row only in origin environment.
      outbox({ ...provenKey, origin_environment_id: b.environmentId }, 43, "open"),
    ],
  };
};

/**
 * I4's sources: I1 plus two snapshots that share its import target. Each repeats entry 251 unread;
 * one changes only the environment, the other only the Chief identity.
 */
export const generateI4Snapshots = (): readonly [
  OldChiefSnapshot,
  OldChiefSnapshot,
  OldChiefSnapshot,
] => {
  const base = generateLegacySnapshot();
  const repeated = LEGACY_IMPORT_COUNTS.i4RepeatedEntryId;
  const copy = (
    snapshotId: string,
    sourceEnvironmentId: string,
    chiefThreadId: string,
  ): OldChiefSnapshot => ({
    metadata: {
      snapshotId,
      sourceEnvironmentId,
      chiefThreadId,
      cursor: LEGACY_IMPORT_COUNTS.cursor,
      provenOriginalTargets: [],
    },
    inboxEntries: [inboxEntry(repeated, chiefThreadId)],
    questions: [],
    outbox: [],
  });
  return [
    base,
    copy(
      "i4-environment",
      LEGACY_FIXTURE_IDS.otherSourceEnvironmentId,
      base.metadata.chiefThreadId,
    ),
    copy("i4-chief", base.metadata.sourceEnvironmentId, LEGACY_FIXTURE_IDS.otherChiefThreadId),
  ];
};

/**
 * Writes a snapshot into a new SQLite file holding only the three old-Chief tables. The file must
 * be the first entry in an empty directory under the OS temp dir, and it is created exclusively,
 * so an existing database is never opened.
 */
export const writeOldChiefSnapshot = (filename: string, snapshot: OldChiefSnapshot) => {
  const dir = NodeFS.realpathSync(NodePath.dirname(filename));
  const tempRoot = NodeFS.realpathSync(NodeOS.tmpdir());
  if (!dir.startsWith(`${tempRoot}${NodePath.sep}`)) {
    throw new Error(`Old-Chief snapshots are written only under ${tempRoot}, not ${dir}.`);
  }
  if (NodeFS.readdirSync(dir).length > 0) {
    throw new Error(`Old-Chief snapshots need a fresh empty directory; ${dir} is not empty.`);
  }
  NodeFS.closeSync(NodeFS.openSync(filename, "wx"));
  const db = new NodeSqlite.DatabaseSync(filename);
  try {
    db.exec("BEGIN");
    for (const statement of OLD_CHIEF_DDL) db.exec(statement);
    const insertAll = (table: string, rows: ReadonlyArray<object>) => {
      const [first] = rows;
      if (first === undefined) return;
      const columns = Object.keys(first);
      const statement = db.prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      );
      for (const row of rows) {
        const values = row as Record<string, NodeSqlite.SQLInputValue>;
        statement.run(...columns.map((column) => values[column] ?? null));
      }
    };
    insertAll("chief_inbox_entries", snapshot.inboxEntries);
    insertAll("chief_coordination_questions", snapshot.questions);
    insertAll("chief_coordination_outbox", snapshot.outbox);
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
};

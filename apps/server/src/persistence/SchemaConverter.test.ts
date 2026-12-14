// @effect-diagnostics nodeBuiltinImport:off - compares rows through its own node:sqlite connection.
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { layer as chiefInboxLayer, ChiefInbox } from "../chiefInbox/ChiefInbox.ts";
import { readProjectLead } from "../orchestration-v2/ProjectLeads.ts";
import {
  generateMigrationHistoryFixture,
  type MigrationHistoryFixtureKind,
  SYNTHETIC_FIXTURE_DATA,
  withUncheckpointedWalSource,
} from "./migrationHistory/syntheticFixtures.ts";
import {
  type ConversionStep,
  convertDatabase,
  SchemaConversionError,
  SchemaConversionRefusedError,
} from "./SchemaConverter.ts";
import { CONVERTIBLE_TABLES, REBUILT_TABLES } from "./SchemaConverterTables.ts";
import main123Json from "./SchemaManifest.main-123.json" with { type: "json" };
import manifestJson from "./SchemaManifest.json" with { type: "json" };
import oldChief126Json from "./SchemaManifest.old-chief-126.json" with { type: "json" };
import { inspectSchema, SchemaManifest, verifyAgainstManifest } from "./SchemaManifest.ts";

const decodeManifest = Schema.decodeSync(SchemaManifest);
const decodeReport = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ variant: Schema.String, schemaDigest: Schema.String })),
);
const candidate = decodeManifest(manifestJson);

const isRefused = Schema.is(SchemaConversionRefusedError);
const isFailed = Schema.is(SchemaConversionError);

/** Rows the fixtures leave out: event logs, a pending effect, odd values and a deleted tail. */
const addEdgeRows = (databasePath: string) => {
  const db = new NodeSqlite.DatabaseSync(databasePath);
  try {
    db.exec(`
      INSERT INTO orchestration_v2_events (sequence, event_id, thread_id, event_type, occurred_at, payload_json)
      VALUES (5, 'event-b', 'thread-synthetic-chief', 'x', '2026-01-01T00:00:00.000Z', '{}'),
        (9, 'event-a', 'thread-synthetic-chief', 'x', '2026-01-01T00:00:00.000Z', '{"big":9007199254740993}'),
        (40, 'event-gone', 'thread-synthetic-chief', 'x', '2026-01-01T00:00:00.000Z', '{}');
      DELETE FROM orchestration_v2_events WHERE sequence = 40;
      INSERT INTO orchestration_v2_effect_outbox
        (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at)
      VALUES ('effect:pending', 'command-1', 'thread-synthetic-chief', 'x', '{}', 'pending',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO orchestration_v2_projection_messages
        (rowid, message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (70, 'message-nul', 'thread-synthetic-chief', 'assistant', 0,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"text":"findable needle"}');
      UPDATE chief_inbox_entries SET text = 'before' || char(0) || 'after' WHERE id = 101;
    `);
  } finally {
    db.close();
  }
};

/** Exact values and storage classes, read without passing text through JavaScript strings. */
const readRows = (databasePath: string, query: string) => {
  const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    const statement = db.prepare(query);
    statement.setReadBigInts(true);
    return statement.all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
};

/** Event order, pending effects and outbox rows, sequences and the inbox, value for value. */
const outstandingQueries = (variant: string) => [
  "SELECT * FROM orchestration_v2_events ORDER BY sequence",
  "SELECT rowid, * FROM orchestration_v2_effect_outbox WHERE status = 'pending'",
  "SELECT name, seq FROM sqlite_sequence ORDER BY name",
  "SELECT id, hex(text), read_at_ms FROM chief_inbox_entries ORDER BY id",
  ...(variant === "old-chief-126"
    ? [
        `SELECT rowid, request_id, destination_key, kind, hex(payload_json), available_at_ms, attempts
         FROM chief_coordination_outbox
         WHERE delivered_at_ms IS NULL AND cancelled_at_ms IS NULL ORDER BY rowid`,
        `SELECT rowid, request_id, hex(question_json), hex(decision_json)
         FROM chief_coordination_questions
         WHERE acknowledged_at_ms IS NULL AND dismissed_at_ms IS NULL ORDER BY rowid`,
        `SELECT intervention_id, state, expires_at_ms, hex(reservation_json)
         FROM chief_coordination_interventions WHERE state = 'pending'`,
      ]
    : []),
];

const workspace = Effect.fn("converterWorkspace")(function* (kind: MigrationHistoryFixtureKind) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const source = path.join(directory, "source.sqlite");
  const destination = path.join(directory, "converted.sqlite");
  const fixture = yield* generateMigrationHistoryFixture(kind, source);
  return { directory, source, destination, copiedWith: fixture.copiedVia };
});

const bytesOf = Effect.fn("bytesOf")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return Buffer.from(yield* fs.readFile(filePath)).toString("base64");
});

/** Neither a destination nor any part of one is left behind. */
const assertNothingWritten = Effect.fn("assertNothingWritten")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const left = (yield* fs.readDirectory(directory)).filter(
    (name) => name.startsWith("converted") || name.startsWith(".schema-convert-"),
  );
  assert.deepStrictEqual(left, []);
});

const TAKEN_SUFFIXES = [
  "",
  "-wal",
  "-shm",
  "-journal",
  ".partial",
  ".partial-wal",
  ".partial-shm",
  ".partial-journal",
];

const CONVERT_SCRIPT = new URL("../../scripts/schema-convert.ts", import.meta.url).pathname;

const convertCommand = (source: string, destination: string, copiedWith: string) =>
  ChildProcess.make(
    process.execPath,
    [CONVERT_SCRIPT, source, destination, "--copied-with", copiedWith],
    { stderr: "ignore" },
  );

const modeOf = Effect.fn("modeOf")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.stat(filePath)).mode & 0o777;
});

const testLayer = Layer.merge(NodeServices.layer, NodeCrypto.layerDigest);

it.layer(testLayer)("schema converter", (it) => {
  it.effect.each([
    ["main-123", main123Json],
    ["old-chief-126", oldChief126Json],
  ] as const)("maps every table and column the %s history records", ([variant, json]) =>
    Effect.sync(() => {
      const skipped = new Set<string>([
        "effect_sql_migrations",
        "sqlite_sequence",
        ...REBUILT_TABLES,
      ]);
      const recorded = decodeManifest(json)
        .objects.filter((object) => object.type === "table" && !skipped.has(object.name))
        .map((object) => [
          object.name,
          object.columns!.filter((column) => column.hidden === 0).map((column) => column.name),
        ]);
      const mapped = Object.entries(CONVERTIBLE_TABLES[variant])
        .map(([table, columns]) => [table, columns.split(" ")])
        .toSorted(([a], [b]) => (a! < b! ? -1 : 1));

      assert.deepStrictEqual(mapped, recorded);
    }),
  );

  // old-.23 is source-commit-unverified: see the fixture spec.
  it.effect.each([
    ["main-123", "main-123"],
    ["old-.22", "old-chief-126"],
    ["old-.23", "old-chief-126"],
  ] as const)("converts %s without losing anything", ([kind, variant]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { directory, source, destination, copiedWith } = yield* workspace(kind);
      addEdgeRows(source);
      if (kind === "main-123") {
        const db = new NodeSqlite.DatabaseSync(source);
        db.exec(`INSERT INTO project_association_requests
          (request_id, home_environment_id, home_project_id, member_environment_id,
           member_project_id, side, state)
          VALUES ('link', 'home', 'source', 'member', 'elsewhere', 'member', 'attached')`);
        db.close();
      }
      const before = yield* bytesOf(source);
      const queries = outstandingQueries(variant);
      const expected = queries.map((query) => readRows(source, query));

      const report = yield* convertDatabase({ source, destination, copiedWith });

      assert.strictEqual(report.variant, variant);
      if (variant === "old-chief-126") {
        assert.include(report.history[0], "source-commit-unverified");
      }
      assert.strictEqual(report.schemaDigest, candidate.digest);
      assert.strictEqual(report.tables.length, Object.keys(CONVERTIBLE_TABLES[variant]).length + 1);
      assert.strictEqual(yield* bytesOf(source), before);
      assert.strictEqual(yield* modeOf(destination), 0o600);
      assert.deepStrictEqual((yield* fs.readDirectory(directory)).toSorted(), [
        "converted.sqlite",
        "source.sqlite",
      ]);
      assert.deepStrictEqual(
        queries.map((query) => readRows(destination, query)),
        expected,
      );
      for (const rows of expected) assert.isAbove(rows.length, 0);
      if (kind === "main-123") {
        assert.deepStrictEqual(
          readRows(destination, "SELECT local_project_id FROM project_association_requests"),
          [{ local_project_id: "elsewhere" }],
        );
      } else {
        assert.deepStrictEqual(
          readRows(destination, "SELECT * FROM project_association_requests"),
          [],
        );
      }

      // The candidate's own code reads the converted database.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const observed = yield* inspectSchema();
        assert.isTrue(verifyAgainstManifest(observed, candidate).matches);

        const { projects, threads } = SYNTHETIC_FIXTURE_DATA;
        const lead = yield* readProjectLead(sql, ProjectId.make(projects.alpha));
        assert.strictEqual(lead?.state, "bound");
        assert.strictEqual(lead?.threadId, ThreadId.make(threads.leadAlpha));

        const inbox = yield* ChiefInbox;
        const unread = yield* inbox.read(ThreadId.make(threads.chief), {}, (id) => id);
        assert.deepStrictEqual(
          unread.entries.map((entry) => entry.senderTitle),
          ["Alpha Lead"],
        );
        assert.strictEqual(unread.through, 103);
        assert.strictEqual(yield* inbox.post(ThreadId.make(threads.leadAlpha), "next"), 104);

        const matches = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search
          WHERE orchestration_v2_message_search MATCH 'needle'
        `;
        assert.deepStrictEqual(matches, [{ rowid: 70 }]);
        // The restored triggers keep the index current.
        yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE rowid = 70`;
        assert.deepStrictEqual(
          yield* sql`
            SELECT rowid FROM orchestration_v2_message_search
            WHERE orchestration_v2_message_search MATCH 'needle'
          `,
          [],
        );
      }).pipe(
        Effect.provide(
          chiefInboxLayer.pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: destination })),
          ),
        ),
      );
    }),
  );

  it.effect("reads rows a WAL source has not checkpointed, and leaves both files alone", () =>
    Effect.gen(function* () {
      const { source, destination, copiedWith } = yield* workspace("old-.22");
      const writer = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(source)),
        (db) => Effect.sync(() => db.close()),
      );
      // Reading joins the write-ahead log, so closing another connection leaves it in place.
      writer.exec(
        "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; SELECT 1 FROM sqlite_schema",
      );
      addEdgeRows(source);
      const before = [yield* bytesOf(source), yield* bytesOf(`${source}-wal`)];
      assert.isAbove(before[1]!.length, 0);

      yield* convertDatabase({ source, destination, copiedWith });

      assert.deepStrictEqual([yield* bytesOf(source), yield* bytesOf(`${source}-wal`)], before);
      assert.deepStrictEqual(
        readRows(destination, "SELECT effect_id FROM orchestration_v2_effect_outbox"),
        [{ effect_id: "effect:pending" }],
      );
    }),
  );

  it.effect("converts from the command line into an owner-only database", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { source, destination, copiedWith } = yield* workspace("old-.23");

      const stdout = yield* spawner.string(convertCommand(source, destination, copiedWith));

      const report = yield* decodeReport(stdout);
      assert.strictEqual(report.variant, "old-chief-126");
      assert.strictEqual(report.schemaDigest, candidate.digest);
      assert.strictEqual(yield* modeOf(destination), 0o600);
      assert.deepStrictEqual(readRows(destination, "SELECT id FROM chief_inbox_entries"), [
        { id: 101n },
        { id: 102n },
        { id: 103n },
      ]);
    }),
  );

  it.effect("never opens the source, so the files beside it stay as they are", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { directory, source, destination, copiedWith } = yield* workspace("old-.23");
      const db = new NodeSqlite.DatabaseSync(source);
      // A WAL database is the one SQLite would map -shm for.
      db.exec("PRAGMA journal_mode = WAL");
      db.close();
      yield* fs.writeFileString(`${source}-shm`, "somebody else's bytes");
      const before = [yield* bytesOf(source), yield* bytesOf(`${source}-shm`)];

      yield* convertDatabase({ source, destination, copiedWith });

      assert.deepStrictEqual([yield* bytesOf(source), yield* bytesOf(`${source}-shm`)], before);
      assert.deepStrictEqual((yield* fs.readDirectory(directory)).toSorted(), [
        "converted.sqlite",
        "source.sqlite",
        "source.sqlite-shm",
      ]);
    }),
  );

  it.effect("finds the log of a symlinked source beside its target", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { directory, source, destination, copiedWith } = yield* workspace("old-.22");
      const writer = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(source)),
        (db) => Effect.sync(() => db.close()),
      );
      writer.exec(
        "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; SELECT 1 FROM sqlite_schema",
      );
      addEdgeRows(source);
      const link = `${directory}/link.sqlite`;
      yield* fs.symlink(source, link);

      yield* convertDatabase({ source: link, destination, copiedWith });

      assert.deepStrictEqual(
        readRows(destination, "SELECT effect_id FROM orchestration_v2_effect_outbox"),
        [{ effect_id: "effect:pending" }],
      );
    }),
  );

  it.effect.each(["-wal", "-shm", "-journal", "-WAL"])(
    "refuses a destination at the source's %s name",
    (suffix) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { directory, source, copiedWith } = yield* workspace("main-123");
        // Reached through a symlinked directory, so the names differ as strings.
        yield* fs.symlink(directory, `${directory}/alias`);
        const destination = `${directory}/alias/source.sqlite${suffix}`;

        const error = yield* Effect.flip(convertDatabase({ source, destination, copiedWith }));

        assert.isTrue(isFailed(error), String(error));
        assert.include(String(error), "source's own file names");
        assert.deepStrictEqual((yield* fs.readDirectory(directory)).toSorted(), [
          "alias",
          "source.sqlite",
        ]);
      }),
  );

  it.effect("refuses a source sidecar name spelled with different Unicode code points", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { directory, source, copiedWith } = yield* workspace("main-123");
      const composed = `${directory}/\u00e9.sqlite`;
      yield* fs.rename(source, composed);

      const error = yield* Effect.flip(
        convertDatabase({
          source: composed,
          destination: `${directory}/e\u0301.sqlite-journal`,
          copiedWith,
        }),
      );

      assert.isTrue(isFailed(error), String(error));
      assert.include(String(error), "source's own file names");
      assert.deepStrictEqual(yield* fs.readDirectory(directory), ["\u00e9.sqlite"]);
    }),
  );

  it.effect("refuses a source with a non-empty journal beside it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { directory, source, destination, copiedWith } = yield* workspace("main-123");
      yield* fs.writeFileString(`${source}-journal`, "half a transaction");

      const error = yield* Effect.flip(convertDatabase({ source, destination, copiedWith }));

      assert.isTrue(isFailed(error), String(error));
      assert.strictEqual(yield* fs.readFileString(`${source}-journal`), "half a transaction");
      yield* assertNothingWritten(directory);
    }),
  );

  // More rows than a page in a WITHOUT ROWID table, and more bytes than a page in another.
  it.effect.each([
    ["none", undefined],
    [
      "orchestration_v2_projection_turn_item_counts",
      "UPDATE orchestration_v2_projection_turn_item_counts SET item_count = 2 WHERE run_key = 'run-2499'",
    ],
    [
      "orchestration_v2_effect_outbox",
      "UPDATE orchestration_v2_effect_outbox SET last_error = 'x' WHERE effect_id = 'large-4'",
    ],
  ] as const)("compares every page, with a change in %s", ([table, change]) =>
    Effect.gen(function* () {
      const { source, destination, copiedWith } = yield* workspace("main-123");
      const db = new NodeSqlite.DatabaseSync(source);
      db.exec(`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
        INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
        SELECT 'thread' || char(0) || 'nul', 'run-' || i, 1 FROM n;
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4)
        INSERT INTO orchestration_v2_effect_outbox
          (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at,
           created_at, updated_at)
        SELECT 'large-' || i, 'c', 't', 'x', printf('%.*c', 5000000, 'a'), 'pending', 'now',
          'now', 'now' FROM n;
      `);
      db.close();

      const result = yield* Effect.result(
        convertDatabase({
          source,
          destination,
          copiedWith,
          afterStep: (step, working) =>
            Effect.sync(() => {
              if (step !== "transferred" || change === undefined) return;
              const converted = new NodeSqlite.DatabaseSync(working);
              converted.exec(change);
              converted.close();
            }),
        }),
      );

      if (change === undefined) {
        assert.strictEqual(result._tag, "Success");
        if (result._tag !== "Success") return;
        const rows = new Map(result.success.tables.map((entry) => [entry.table, entry.rows]));
        assert.strictEqual(rows.get("orchestration_v2_projection_turn_item_counts"), 2500);
        assert.strictEqual(rows.get("orchestration_v2_effect_outbox"), 4);
      } else {
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") assert.include(String(result.failure), `${table} differs`);
      }
    }),
  );

  it.effect.each([
    ["fresh", "fresh"],
    ["candidate-129", "current"],
    ["partial", "partial"],
    ["future", "future"],
    ["unknown", "unknown"],
    ["wal-uncheckpointed", "unknown"],
  ] as const)("refuses %s", ([kind, classification]) =>
    Effect.gen(function* () {
      const { directory, source, destination, copiedWith } = yield* workspace(kind);
      const before = yield* bytesOf(source);

      const error = yield* Effect.flip(convertDatabase({ source, destination, copiedWith }));

      assert.isTrue(isRefused(error), String(error));
      if (isRefused(error)) {
        assert.strictEqual(error.classification, classification);
        assert.isAbove(error.reasons.length, 0);
      }
      assert.strictEqual(yield* bytesOf(source), before);
      yield* assertNothingWritten(directory);
    }),
  );

  it.effect.each([undefined, "raw-main-file-only", "empty-file"])(
    "refuses a copy made with %s before opening it",
    (copiedWith) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const wal = yield* withUncheckpointedWalSource(path.join(directory, "live.sqlite"));
        yield* wal.commitWalOnlyColumnChange();
        const source = path.join(directory, "raw.sqlite");
        yield* fs.copyFile(wal.dbPath, source);

        const error = yield* Effect.flip(
          convertDatabase({
            source,
            destination: path.join(directory, "converted.sqlite"),
            copiedWith,
          }),
        );

        assert.isTrue(isRefused(error), String(error));
        if (isRefused(error)) assert.strictEqual(error.classification, "untrusted-copy");
        assert.isFalse(yield* fs.exists(`${source}-shm`));
        yield* assertNothingWritten(directory);
      }),
  );

  it.effect.each(TAKEN_SUFFIXES)(
    "exits non-zero and touches nothing when the destination%s already exists",
    (suffix) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { directory, source, destination, copiedWith } = yield* workspace("main-123");
        const sentinel = `${destination}${suffix}`;
        yield* fs.writeFileString(sentinel, "keep me");

        const exitCode = yield* spawner.exitCode(convertCommand(source, destination, copiedWith));

        assert.notStrictEqual(Number(exitCode), 0);
        assert.strictEqual(yield* fs.readFileString(sentinel), "keep me");
        assert.deepStrictEqual(
          (yield* fs.readDirectory(directory)).toSorted(),
          [sentinel.slice(directory.length + 1), "source.sqlite"].toSorted(),
        );
      }),
  );

  // Another writer takes a name once everything is verified, just before publication.
  it.effect.each([...TAKEN_SUFFIXES.map((suffix) => [suffix]), ["", "-wal"]])(
    "publishes nothing when destination%s arrives late",
    (suffixes) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { directory, source, destination, copiedWith } = yield* workspace("main-123");
        const arrived = suffixes.map((suffix) => `${destination}${suffix}`);

        const error = yield* Effect.flip(
          convertDatabase({
            source,
            destination,
            copiedWith,
            afterStep: (step) =>
              step === "verified"
                ? Effect.forEach(arrived, (file) => fs.writeFileString(file, "theirs"))
                : Effect.void,
          }),
        );

        assert.isTrue(isFailed(error), String(error));
        for (const file of arrived) {
          assert.strictEqual(yield* fs.readFileString(file), "theirs");
        }
        assert.deepStrictEqual(
          (yield* fs.readDirectory(directory)).toSorted(),
          [...arrived.map((file) => file.slice(directory.length + 1)), "source.sqlite"].toSorted(),
        );
      }),
  );

  it.effect.each(["before", "late"])(
    "treats a dangling symlink at the destination as taken, arriving %s",
    (arrival) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { directory, source, destination, copiedWith } = yield* workspace("main-123");
        const target = `${directory}/nowhere`;
        const link = fs.symlink(target, destination);
        if (arrival === "before") yield* link;

        const error = yield* Effect.flip(
          convertDatabase({
            source,
            destination,
            copiedWith,
            afterStep: (step) => (step === "verified" && arrival === "late" ? link : Effect.void),
          }),
        );

        assert.isTrue(isFailed(error), String(error));
        assert.strictEqual(yield* fs.readLink(destination), target);
        assert.isFalse(yield* fs.exists(target));
        assert.deepStrictEqual((yield* fs.readDirectory(directory)).toSorted(), [
          "converted.sqlite",
          "source.sqlite",
        ]);
      }),
  );

  it.effect.each([
    ["a lost row", "DELETE FROM chief_inbox_entries WHERE id = 101", "chief_inbox_entries differs"],
    [
      "a changed value",
      "UPDATE project_leads SET revision = revision + 1",
      "project_leads differs",
    ],
    ["an invented value", "UPDATE chief_inbox_entries SET report_id = 'x'", "has data"],
    ["a changed schema", "CREATE TABLE stray (a TEXT)", "does not match the pinned candidate"],
    ["a lost vacuum mode", "PRAGMA auto_vacuum = NONE; VACUUM", "auto_vacuum is not incremental"],
    [
      "a broken reference",
      "INSERT INTO chief_coordination_unrouted_requests VALUES ('gone')",
      "foreign_key_check",
    ],
  ] as const)("writes no destination after %s", ([, statement, problem]) =>
    Effect.gen(function* () {
      const { directory, source, destination, copiedWith } = yield* workspace("old-.23");

      const error = yield* Effect.flip(
        convertDatabase({
          source,
          destination,
          copiedWith,
          afterStep: (step, working) =>
            Effect.sync(() => {
              if (step !== "transferred") return;
              const db = new NodeSqlite.DatabaseSync(working, {
                enableForeignKeyConstraints: false,
              });
              db.exec(statement);
              db.close();
            }),
        }),
      );

      assert.isTrue(isFailed(error), String(error));
      assert.include(String(error), problem);
      yield* assertNothingWritten(directory);
    }),
  );

  // One step per table, plus schema-built, sequences-copied, search-rebuilt, transferred, verified.
  const conversionSteps = Object.keys(CONVERTIBLE_TABLES["old-chief-126"]).length + 5;

  it.effect("reports every conversion step that an interrupt can follow", () =>
    Effect.gen(function* () {
      const { source, destination, copiedWith } = yield* workspace("old-.23");
      const steps: ConversionStep[] = [];
      yield* convertDatabase({
        source,
        destination,
        copiedWith,
        afterStep: (step) => Effect.sync(() => steps.push(step)),
      });
      assert.strictEqual(steps.length, conversionSteps);
    }),
  );

  // A case per step keeps each to at most one conversion, which slow CI disks take seconds over.
  it.effect.each(Array.from({ length: conversionSteps }, (_, index) => index))(
    "leaves no destination when interrupted after step %i",
    (index) =>
      Effect.gen(function* () {
        const { directory, source, destination, copiedWith } = yield* workspace("old-.23");
        const before = yield* bytesOf(source);
        // Alternate between an interrupt and a defect, both raised inside the conversion.
        const stop = index % 2 === 0 ? Effect.interrupt : Effect.die("injected");
        let reached = 0;
        const exit = yield* Effect.exit(
          convertDatabase({
            source,
            destination,
            copiedWith,
            afterStep: () => (reached++ === index ? stop : Effect.void),
          }),
        );

        assert.strictEqual(reached, index + 1);
        assert.isTrue(Exit.isFailure(exit));
        yield* assertNothingWritten(directory);
        assert.strictEqual(yield* bytesOf(source), before);
      }),
  );

  it.effect("writes no destination when the source changes underneath it", () =>
    Effect.gen(function* () {
      const { directory, source, destination, copiedWith } = yield* workspace("main-123");

      const error = yield* Effect.flip(
        convertDatabase({
          source,
          destination,
          copiedWith,
          afterStep: (step) =>
            Effect.sync(() => {
              if (step === "transferred") addEdgeRows(source);
            }),
        }),
      );

      assert.isTrue(isFailed(error), String(error));
      assert.include(String(error), "source changed");
      yield* assertNothingWritten(directory);
    }),
  );
});

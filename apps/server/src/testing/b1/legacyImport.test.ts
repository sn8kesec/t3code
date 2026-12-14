// @effect-diagnostics nodeBuiltinImport:off - reads the written snapshot back with node:sqlite and hashes its schema.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  generateI4Snapshots,
  generateLegacySnapshot,
  LEGACY_IMPORT_COUNTS,
  OLD_CHIEF_SOURCE,
  writeOldChiefSnapshot,
} from "./legacyImport.ts";
import type { OutboxKey } from "./legacyImport.ts";

const counts = LEGACY_IMPORT_COUNTS;
const outboxKey = (key: OutboxKey) =>
  JSON.stringify([
    key.origin_environment_id,
    key.request_id,
    key.destination_environment_id,
    key.destination_key,
    key.kind,
  ]);

it("generates I1's source with the matrix's exact counts", () => {
  const snapshot = generateLegacySnapshot();
  assert.deepStrictEqual(snapshot, generateLegacySnapshot());
  assert.strictEqual(snapshot.metadata.cursor, counts.cursor);

  const entries = snapshot.inboxEntries;
  assert.strictEqual(entries.length, counts.entries);
  assert.deepStrictEqual(
    entries.map((entry) => entry.id),
    Array.from({ length: counts.entries }, (_, index) => index + 1),
  );
  assert.isTrue(entries.slice(0, counts.readEntries).every((entry) => entry.read_at_ms !== null));
  assert.deepStrictEqual(
    entries.filter((entry) => entry.read_at_ms === null).map((entry) => entry.id),
    [...counts.unreadEntryIds],
  );

  const acknowledged = snapshot.questions.filter((row) => row.acknowledged_at_ms !== null);
  const dismissed = snapshot.questions.filter((row) => row.dismissed_at_ms !== null);
  assert.strictEqual(acknowledged.length, counts.acknowledgedDecisions);
  assert.isTrue(acknowledged.every((row) => row.decision_json !== null));
  assert.strictEqual(dismissed.length, counts.dismissals);
  assert.isTrue(dismissed.every((row) => row.acknowledged_at_ms === null));
  assert.strictEqual(new Set(snapshot.questions.map((row) => row.request_id)).size, 3);
  assert.strictEqual(new Set(snapshot.questions.map((row) => row.origin_environment_id)).size, 3);

  const outbox = snapshot.outbox;
  assert.strictEqual(outbox.length, counts.outboxRows);
  assert.strictEqual(new Set(outbox.map(outboxKey)).size, counts.outboxRows);
  const delivered = outbox.filter((row) => row.delivered_at_ms !== null);
  const cancelled = outbox.filter((row) => row.cancelled_at_ms !== null);
  const open = outbox.filter((row) => row.delivered_at_ms === null && row.cancelled_at_ms === null);
  assert.strictEqual(delivered.length, counts.deliveredOutboxRows);
  assert.strictEqual(cancelled.length, counts.cancelledOutboxRows);
  assert.strictEqual(open.length, counts.openOutboxRows);
  const proven = snapshot.metadata.provenOriginalTargets.map((target) => outboxKey(target.key));
  assert.strictEqual(proven.length, counts.provenOpenOutboxRows);
  assert.includeMembers(open.map(outboxKey), proven);

  const differsOnlyIn = (field: keyof OutboxKey) =>
    outbox.some((left) =>
      outbox.some(
        (right) =>
          left !== right &&
          left[field] !== right[field] &&
          outboxKey({ ...left, [field]: "" }) === outboxKey({ ...right, [field]: "" }),
      ),
    );
  // Every key field matters: dropping any one of them would merge a pair of rows.
  for (const field of [
    "origin_environment_id",
    "request_id",
    "destination_environment_id",
    "destination_key",
    "kind",
  ] as const) {
    assert.isTrue(differsOnlyIn(field), field);
  }
});

it("keeps I4's copies of entry 251 distinct by environment and Chief identity", () => {
  const [base, environmentCopy, chiefCopy] = generateI4Snapshots();
  const rows = [base, environmentCopy, chiefCopy].flatMap((snapshot) =>
    snapshot.inboxEntries.map((entry) => ({
      ...entry,
      env: snapshot.metadata.sourceEnvironmentId,
    })),
  );
  const nativeKey = (row: (typeof rows)[number]) =>
    JSON.stringify([row.env, row.chief_thread_id, row.id]);
  assert.strictEqual(rows.length, counts.i4Entries);
  assert.strictEqual(new Set(rows.map(nativeKey)).size, counts.i4Entries);
  assert.strictEqual(rows.filter((row) => row.read_at_ms === null).length, counts.i4UnreadEntries);
  assert.strictEqual(
    new Set(rows.map((row) => JSON.stringify([row.env, row.chief_thread_id]))).size,
    counts.i4Inboxes,
  );

  const original = base.inboxEntries.find((entry) => entry.id === counts.i4RepeatedEntryId);
  assert.isDefined(original);
  if (original === undefined) return;
  assert.deepStrictEqual(environmentCopy.inboxEntries, [original]);
  assert.notStrictEqual(
    environmentCopy.metadata.sourceEnvironmentId,
    base.metadata.sourceEnvironmentId,
  );
  assert.strictEqual(environmentCopy.metadata.chiefThreadId, base.metadata.chiefThreadId);
  assert.deepStrictEqual(chiefCopy.inboxEntries, [
    { ...original, chief_thread_id: chiefCopy.metadata.chiefThreadId },
  ]);
  assert.notStrictEqual(chiefCopy.metadata.chiefThreadId, base.metadata.chiefThreadId);
  assert.strictEqual(chiefCopy.metadata.sourceEnvironmentId, base.metadata.sourceEnvironmentId);
  for (const snapshot of [base, environmentCopy, chiefCopy]) {
    assert.strictEqual(snapshot.metadata.cursor, counts.cursor);
  }
});

it.layer(NodeServices.layer)("old-Chief snapshot database", (it) => {
  it.effect("matches the old-Chief 126 table SQL and holds every generated row", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-b1-legacy-" });
      const filename = path.join(dir, "old-chief.sqlite");
      const snapshot = generateLegacySnapshot();
      writeOldChiefSnapshot(filename, snapshot);

      const db = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
      try {
        for (const [table, sha256] of Object.entries(OLD_CHIEF_SOURCE.tableSha256)) {
          const row = db
            .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
            .get(table) as { sql: string };
          assert.strictEqual(
            NodeCrypto.createHash("sha256").update(row.sql).digest("hex"),
            sha256,
            table,
          );
        }
        const count = (table: string) =>
          (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
        assert.strictEqual(count("chief_inbox_entries"), counts.entries);
        assert.strictEqual(count("chief_coordination_questions"), 3);
        assert.strictEqual(count("chief_coordination_outbox"), counts.outboxRows);
      } finally {
        db.close();
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an existing file and leaves it byte-unchanged", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-b1-legacy-" });
      const filename = path.join(dir, "old-chief.sqlite");
      const original = new TextEncoder().encode("not a fixture database");
      yield* fs.writeFile(filename, original);
      assert.throws(() => writeOldChiefSnapshot(filename, generateLegacySnapshot()));
      assert.deepStrictEqual(yield* fs.readFile(filename), original);

      const other = yield* fs.makeTempDirectoryScoped({ prefix: "t3-b1-legacy-" });
      yield* fs.writeFileString(path.join(other, "occupant"), "");
      assert.throws(() =>
        writeOldChiefSnapshot(path.join(other, "old-chief.sqlite"), generateLegacySnapshot()),
      );
      assert.isFalse(yield* fs.exists(path.join(other, "old-chief.sqlite")));
    }).pipe(Effect.scoped),
  );
});

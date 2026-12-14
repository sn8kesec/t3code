// @effect-diagnostics nodeBuiltinImport:off - Hashes the database files to show the preflight never touches them.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { runMigrations } from "../persistence/Migrations.ts";
import { generateMigrationHistoryFixture } from "../persistence/migrationHistory/syntheticFixtures.ts";

import { runServicePreflight } from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

const filesOf = (directory: string) =>
  Object.fromEntries(
    NodeFS.readdirSync(directory)
      .toSorted()
      .map((entry) => [
        entry,
        NodeCrypto.createHash("sha256")
          .update(NodeFS.readFileSync(NodePath.join(directory, entry)))
          .digest("hex"),
      ]),
  );

// A running server under load: commits rows back to back in WAL mode for `forMs`, then closes.
const WRITER = `
const NodeFS = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const [, path, forMs] = process.argv;
const db = new DatabaseSync(path);
db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
const insert = db.prepare("INSERT INTO workflow_store (key, value_json, updated_at) VALUES (?, '1', 1)");
const until = Date.now() + Number(forMs);
let rows = 0;
insert.run(process.pid + "-" + rows++);
NodeFS.writeSync(1, "writing\\n");
while (Date.now() < until) insert.run(process.pid + "-" + rows++);
db.close();
`;

const startWriter = (databasePath: string, forMs: number) =>
  Effect.acquireRelease(
    Effect.callback<NodeChildProcess.ChildProcess>((resume) => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", WRITER, databasePath, String(forMs)],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      child.stdout.once("data", () => resume(Effect.succeed(child)));
      child.once("exit", (code) => resume(Effect.die(new Error(`The writer exited with ${code}`))));
    }),
    (child) =>
      Effect.sync(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }),
  );

it.layer(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))("service preflight", (it) => {
  const missingDatabase = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return NodePath.join(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
      "statev2.sqlite",
    );
  });

  // regression: #13239 a stale CLI shadowing the updated one kept "updating" to itself
  it.effect.each([1])(
    "blocks legacy launcher protocol %i with exact recovery steps",
    (launcherProtocol) =>
      Effect.gen(function* () {
        const result = yield* runServicePreflight({
          databasePath: yield* missingDatabase,
          launcherProtocol,
          version: "9.8.7",
        });

        expect(result).toMatchObject({ status: "blocked", version: "9.8.7" });
        const reason = result.status === "blocked" ? result.reason : "";
        expect(reason).toMatch(new RegExp(`\\b${launcherProtocol}\\b`));
        expect(reason).toMatch(new RegExp(`\\b${SERVICE_LAUNCHER_PROTOCOL}\\b`));
        expect(reason).toContain(
          "curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=9.8.7 sh",
        );
        expect(reason).toContain("~/.local/bin/t3 service install");
        expect(reason).toContain("t3 --version");
        expect(reason).toContain("which -a t3");
      }),
  );

  // regression: #34502 every installed launcher was protocol 3, so protocol 4 blocked every remote update
  it.effect.each([3, SERVICE_LAUNCHER_PROTOCOL])(
    "is ready under launcher protocol %i and reports it back",
    (launcherProtocol) =>
      Effect.gen(function* () {
        // A released server accepts a ready result only when it names that server's own protocol.
        expect(
          yield* runServicePreflight({
            databasePath: yield* missingDatabase,
            launcherProtocol,
            version: "9.8.7",
          }),
        ).toEqual({ status: "ready", version: "9.8.7", launcherProtocol });
      }),
  );

  const preflight = (databasePath: string) =>
    runServicePreflight({ databasePath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });

  it.effect("is ready only for a store the startup guard accepts, and never touches it", () =>
    Effect.gen(function* () {
      const current = yield* missingDatabase;
      yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename: current })));
      const db = new NodeSqlite.DatabaseSync(current);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      db.exec(
        `INSERT INTO workflow_store (key, value_json, updated_at) VALUES ('wal', '"row"', 1)`,
      );
      // The writer stays open, as the running server's does, so the WAL holds committed rows.
      const before = filesOf(NodePath.dirname(current));
      expect((yield* preflight(current)).status).toBe("ready");
      expect(filesOf(NodePath.dirname(current))).toEqual(before);

      db.exec("ALTER TABLE chief_coordination_supervisors ADD COLUMN drift_note TEXT");
      const drifted = filesOf(NodePath.dirname(current));
      const refused = yield* preflight(current);
      expect(refused.status).toBe("blocked");
      expect(refused.status === "blocked" ? refused.reason : "").toContain("Refused (drift)");
      expect(filesOf(NodePath.dirname(current))).toEqual(drifted);
      db.close();
    }),
  );

  it.effect("waits out a server's writes with spaced retries, then asks for a retry", () =>
    Effect.gen(function* () {
      const current = yield* missingDatabase;
      yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename: current })));
      const db = new NodeSqlite.DatabaseSync(current);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      let writes = 0;
      let rows = 0;
      // The running server commits a row while each check copies the store.
      const writer = (burst: number) => ({
        afterSnapshot: () =>
          Effect.sync(() => {
            writes += 1;
            if (writes > burst) return;
            db.prepare(
              `INSERT INTO workflow_store (key, value_json, updated_at) VALUES (?, '"row"', 1)`,
            ).run(`write-${(rows += 1)}`);
          }),
      });
      const check = (burst: number) =>
        runServicePreflight({
          databasePath: current,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          version: "9.9.9",
          guard: writer(burst),
        });

      const started = yield* Clock.currentTimeMillis;
      const busy = yield* check(Number.POSITIVE_INFINITY);
      const elapsed = (yield* Clock.currentTimeMillis) - started;
      expect(writes).toBe(5);
      // Four spaced retries: 250 + 500 + 1000 + 2000 ms.
      expect(elapsed).toBeGreaterThanOrEqual(3_500);
      expect(elapsed).toBeLessThan(6_000);
      expect(busy.status).toBe("blocked");
      const reason = busy.status === "blocked" ? busy.reason : "";
      expect(reason).toContain("server kept writing to its database");
      expect(reason).toContain("Retry the update");
      expect(reason).not.toContain("close that program");

      writes = 0;
      const settled = yield* check(2);
      expect(settled.status === "blocked" ? settled.reason : settled.status).toBe("ready");
      expect(writes).toBe(3);
      db.close();
    }).pipe(TestClock.withLive),
  );

  it.effect(
    "rides over a server's write burst, and stops within seconds under continuous writes",
    () =>
      Effect.gen(function* () {
        const current = yield* missingDatabase;
        yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename: current })));
        const timed = Effect.gen(function* () {
          const started = yield* Clock.currentTimeMillis;
          const result = yield* preflight(current);
          return { result, elapsed: (yield* Clock.currentTimeMillis) - started };
        });

        yield* startWriter(current, 1_000);
        const burst = yield* timed;
        expect(burst.result.status === "blocked" ? burst.result.reason : "ready").toBe("ready");

        yield* startWriter(current, Number.POSITIVE_INFINITY);
        const busy = yield* timed;
        expect(busy.result.status).toBe("blocked");
        const reason = busy.result.status === "blocked" ? busy.result.reason : "";
        expect(reason).toContain("server kept writing to its database");
        expect(reason).not.toContain("close that program");
        expect(busy.elapsed).toBeGreaterThanOrEqual(3_500);
        expect(busy.elapsed).toBeLessThan(8_000);
      }).pipe(Effect.scoped, TestClock.withLive),
  );

  it.effect.each([
    ["main-123", "known-upgradable"],
    ["old-.23", "known-upgradable"],
  ] as const)("blocks a %s store as %s without touching it", ([kind, classification]) =>
    Effect.gen(function* () {
      const databasePath = yield* missingDatabase;
      yield* generateMigrationHistoryFixture(kind, databasePath);
      const before = filesOf(NodePath.dirname(databasePath));
      const result = yield* preflight(databasePath);
      expect(result.status).toBe("blocked");
      expect(result.status === "blocked" ? result.reason : "").toContain(
        `Refused (${classification})`,
      );
      expect(filesOf(NodePath.dirname(databasePath))).toEqual(before);
    }),
  );

  it.effect("blocks a store a newer build migrated, and one it cannot read", () =>
    Effect.gen(function* () {
      const databasePath = yield* missingDatabase;
      yield* runMigrations().pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: databasePath })),
      );
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (130, 'FromNightly')");
      db.close();
      const newer = yield* preflight(databasePath);
      expect(newer.status === "blocked" ? newer.reason : "").toContain("Refused (future)");

      const unreadable = yield* missingDatabase;
      NodeFS.writeFileSync(unreadable, "not a database");
      const damaged = yield* preflight(unreadable);
      expect(damaged.status === "blocked" ? damaged.reason : "").toContain("Refused (damaged)");
    }),
  );
});

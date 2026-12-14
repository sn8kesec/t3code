// @effect-diagnostics nodeBuiltinImport:off - Hashes the database files to show the preflight never touches them.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as DatabaseGuard from "../persistence/DatabaseGuard.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { generateMigrationHistoryFixture } from "../persistence/migrationHistory/syntheticFixtures.ts";

import packageJson from "../../package.json" with { type: "json" };
import * as ProcessRunner from "../processRunner.ts";
import { PinnedRuntimePreflightBlockedError } from "./pinnedRuntime.ts";
import { runServicePreflight, runStagedServicePreflight } from "./servicePreflight.ts";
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
// Back to back: a gap between writes lets a snapshot through, and that one is rightly ready.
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
    // Waits for the exit, so the temporary directory goes only after the writer.
    (child) =>
      Effect.callback<void>((resume) => {
        if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.void);
        child.once("exit", () => resume(Effect.void));
        child.kill();
      }),
  );

// A running server that commits a row whenever it is asked, so a check can count on a write.
const DRIVEN_WRITER = `
const NodeFS = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
const insert = db.prepare("INSERT INTO workflow_store (key, value_json, updated_at) VALUES (?, '1', 1)");
let rows = 0;
const commit = () => {
  insert.run(process.pid + "-" + rows++);
  NodeFS.writeSync(1, "committed\\n");
};
commit();
process.stdin.on("data", (chunk) => chunk.toString().trim().split("\\n").forEach(commit));
process.stdin.on("end", () => db.close());
`;

const startDrivenWriter = (databasePath: string) =>
  Effect.acquireRelease(
    Effect.callback<NodeChildProcess.ChildProcess>((resume) => {
      const child = NodeChildProcess.spawn(process.execPath, ["-e", DRIVEN_WRITER, databasePath], {
        stdio: ["pipe", "pipe", "inherit"],
      });
      child.stdout.once("data", () => resume(Effect.succeed(child)));
      child.once("exit", (code) => resume(Effect.die(new Error(`The writer exited with ${code}`))));
    }),
    (child) =>
      Effect.callback<void>((resume) => {
        if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.void);
        child.once("exit", () => resume(Effect.void));
        child.stdin?.end();
      }),
  ).pipe(
    Effect.map((child) => ({
      // Fails as soon as the writer exits or a pipe breaks, so a lost writer cannot hang a check.
      commit: Effect.callback<void>((resume) => {
        const settle = (outcome: Effect.Effect<void>) => {
          child.stdout?.off("data", committed);
          child.stdout?.off("error", broke);
          child.stdin?.off("error", broke);
          child.off("exit", exited);
          resume(outcome);
        };
        const committed = () => settle(Effect.void);
        const broke = (error: Error) => settle(Effect.die(error));
        const exited = (code: number | null) =>
          settle(Effect.die(new Error(`The writer exited with ${code}`)));
        if (child.exitCode !== null || child.signalCode !== null) return exited(child.exitCode);
        child.stdout?.once("data", committed);
        child.stdout?.once("error", broke);
        child.stdin?.once("error", broke);
        child.once("exit", exited);
        child.stdin?.write("commit\n");
        return Effect.sync(() => settle(Effect.interrupt));
      }),
    })),
  );

// Size, mtime and ctime of the files the guard compares: a write that changes none of them,
// as on a filesystem with coarse timestamps, would go unseen.
const identitiesOf = (databasePath: string) =>
  Object.fromEntries(
    ["", "-wal"].map((suffix) => {
      const stat = NodeFS.statSync(databasePath + suffix, { bigint: true, throwIfNoEntry: false });
      const identity =
        stat === undefined ? "absent" : `${stat.size} ${stat.mtimeNs} ${stat.ctimeNs}`;
      return [NodePath.basename(databasePath) + suffix, identity];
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

  it.effect.each([["ready"], ["blocked"]] as const)(
    "the preflight command prints exactly one JSON value for a %s store",
    ([expected]) =>
      Effect.gen(function* () {
        const current = yield* missingDatabase;
        yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename: current })));
        if (expected === "blocked") {
          const db = new NodeSqlite.DatabaseSync(current);
          db.exec("ALTER TABLE chief_coordination_supervisors ADD COLUMN drift_note TEXT");
          db.close();
        }
        const home = NodePath.dirname(current);
        const { stdout, stderr } = yield* Effect.promise(
          () =>
            new Promise<{ stdout: string; stderr: string }>((resolve, reject) =>
              NodeChildProcess.execFile(
                process.execPath,
                [
                  NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)),
                  "__service-preflight",
                  "--database-path",
                  current,
                  "--launcher-protocol",
                  String(SERVICE_LAUNCHER_PROTOCOL),
                ],
                {
                  encoding: "utf8",
                  env: { ...process.env, T3CODE_HOME: home, T3CODE_TELEMETRY_ENABLED: "false" },
                },
                (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr })),
              ),
            ),
        );
        // The updater decodes all of stdout as one JSON value.
        const lines = stdout.trim().split("\n");
        expect(lines, stderr).toHaveLength(1);
        expect(JSON.parse(stdout)).toMatchObject({ status: expected });
        expect(stdout + stderr).not.toContain(DatabaseGuard.SNAPSHOT_PREFIX);
      }),
  );

  // The staged entry point below is a POSIX shell script.
  for (const store of ["absent", "current", "future"] as const) {
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      `the staged preflight runs the real command and decodes its answer (${store} store)`,
      () =>
        Effect.gen(function* () {
          const databasePath = yield* missingDatabase;
          const home = NodePath.dirname(databasePath);
          if (store !== "absent") {
            yield* runMigrations().pipe(
              Effect.provide(NodeSqliteClient.layer({ filename: databasePath })),
            );
          }
          if (store === "future") {
            const db = new NodeSqlite.DatabaseSync(databasePath);
            db.exec(
              "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (130, 'FromNightly')",
            );
            db.close();
          }
          // A staged runtime's entry point: this checkout's CLI, with its home kept here.
          const versionDir = NodePath.join(home, "runtime");
          const entryPath = NodePath.join(versionDir, "t3");
          NodeFS.mkdirSync(versionDir);
          NodeFS.writeFileSync(
            entryPath,
            [
              "#!/bin/sh",
              `export T3CODE_HOME=${JSON.stringify(home)} T3CODE_TELEMETRY_ENABLED=false`,
              `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)))} "$@"`,
            ].join("\n"),
            { mode: 0o755 },
          );
          const runner = yield* ProcessRunner.ProcessRunner;
          const outcome = yield* runStagedServicePreflight({
            runner,
            runtime: { versionDir, entryPath, sentinelPath: NodePath.join(versionDir, "ready") },
            targetVersion: packageJson.version,
            databasePath,
            launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          }).pipe(Effect.exit);
          if (store === "future") {
            expect(Exit.isFailure(outcome)).toBe(true);
            const failure = Exit.isFailure(outcome) ? Cause.squash(outcome.cause) : undefined;
            expect(failure).toBeInstanceOf(PinnedRuntimePreflightBlockedError);
            expect(
              String(Predicate.hasProperty(failure, "reason") ? failure.reason : ""),
            ).toContain("Refused (future)");
          } else {
            expect(Exit.isSuccess(outcome), String(outcome)).toBe(true);
          }
        }).pipe(Effect.provide(ProcessRunner.layer)),
    );
  }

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

        // A real second process commits inside every check's window, as a busy server's would.
        const writer = yield* startDrivenWriter(current);
        const windows: Array<{ before: object; after: object }> = [];
        const started = yield* Clock.currentTimeMillis;
        const busy = yield* runServicePreflight({
          databasePath: current,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          guard: {
            afterSnapshot: () =>
              Effect.gen(function* () {
                const before = identitiesOf(current);
                yield* writer.commit;
                windows.push({ before, after: identitiesOf(current) });
              }),
          },
        });
        const elapsed = (yield* Clock.currentTimeMillis) - started;
        expect(windows).toHaveLength(5);
        for (const window of windows) {
          expect(window.after, JSON.stringify(windows)).not.toEqual(window.before);
        }
        expect(busy.status).toBe("blocked");
        const reason = busy.status === "blocked" ? busy.reason : "";
        expect(reason).toContain("server kept writing to its database");
        expect(reason).not.toContain("close that program");
        expect(elapsed).toBeGreaterThanOrEqual(3_500);
        expect(elapsed).toBeLessThan(8_000);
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

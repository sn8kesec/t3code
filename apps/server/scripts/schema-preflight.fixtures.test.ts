import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import {
  generateMigrationHistoryFixture,
  MIGRATION_HISTORY_FIXTURE_KINDS,
  type MigrationHistoryFixtureKind,
  withUncheckpointedWalSource,
} from "../src/persistence/migrationHistory/syntheticFixtures.ts";
import { preflightFile } from "./schema-preflight.ts";

const EXPECTED: Record<MigrationHistoryFixtureKind, string> = {
  fresh: "fresh",
  "main-123": "known-upgradable/main-123",
  "candidate-129": "current",
  "old-.22": "known-upgradable/old-chief-126",
  "old-.23": "known-upgradable/old-chief-126",
  partial: "partial",
  future: "future",
  unknown: "unknown",
  // Its extra Supervisor column exists only in the write-ahead log the backup carried over.
  "wal-uncheckpointed": "unknown",
};

const classify = Effect.fn("classifyFixtureCopy")(function* (
  databasePath: string,
  copiedWith: string | undefined,
) {
  const { classification, variant } = yield* preflightFile(databasePath, copiedWith);
  return variant === null ? classification : `${classification}/${variant}`;
});

const makeFixture = Effect.fn("makeFixture")(function* (kind: MigrationHistoryFixtureKind) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  return yield* generateMigrationHistoryFixture(kind, path.join(directory, `${kind}.sqlite`));
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "schema preflight on the history fixtures",
  (it) => {
    // old-.23 is source-commit-unverified: see the fixture spec.
    it.effect.each(MIGRATION_HISTORY_FIXTURE_KINDS)("classifies %s", (kind) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture(kind);

        assert.strictEqual(yield* classify(fixture.path, fixture.copiedVia), EXPECTED[kind]);
      }),
    );

    it.effect("keeps the .23 caveat on the variant it shares with .22", () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture("old-.23");
        const result = yield* preflightFile(fixture.path, fixture.copiedVia);

        assert.strictEqual(fixture.verification, "source-commit-unverified");
        assert.include(result.reasons[0], "source-commit-unverified");
      }),
    );

    it.effect.each([undefined, "raw-main-file-only"])(
      "does not call a zero-byte file fresh when the copy method is %s",
      (copiedWith) =>
        Effect.gen(function* () {
          const fixture = yield* makeFixture("fresh");

          assert.strictEqual(yield* classify(fixture.path, copiedWith), "untrusted-copy");
        }),
    );

    it.effect("refuses empty-file for a file with content", () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture("candidate-129");

        assert.strictEqual(yield* classify(fixture.path, "empty-file"), "untrusted-copy");
      }),
    );

    it.effect.each(["-wal", "-shm", "-journal"])(
      "refuses empty-file when the %s sidecar has content",
      (suffix) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const fixture = yield* makeFixture("fresh");
          yield* fs.writeFileString(`${fixture.path}${suffix}`, "");
          assert.strictEqual(yield* classify(fixture.path, "empty-file"), "fresh");

          yield* fs.writeFileString(`${fixture.path}${suffix}`, "data");
          assert.strictEqual(yield* classify(fixture.path, "empty-file"), "untrusted-copy");
        }),
    );

    it.effect("classifies a backup of an empty database as fresh", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const source = path.join(directory, "empty.sqlite");
        const copy = path.join(directory, "copy.sqlite");
        // Changing the journal mode writes the header page, so the backup is a real database.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`VACUUM INTO ${copy}`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));

        assert.strictEqual(yield* classify(copy, "vacuum-into"), "fresh");
      }),
    );

    it.effect("refuses a copy of the main file alone", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const wal = yield* withUncheckpointedWalSource(path.join(directory, "source.sqlite"));
        yield* wal.commitWalOnlyColumnChange();
        const raw = path.join(directory, "raw.sqlite");
        yield* fs.copyFile(wal.dbPath, raw);

        assert.strictEqual(yield* classify(raw, "raw-main-file-only"), "untrusted-copy");
        // Nothing in the file says it is incomplete: the check rests on the declared method.
        assert.strictEqual(yield* classify(raw, "sqlite-backup"), "current");
      }),
    );
  },
);

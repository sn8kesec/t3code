// @effect-diagnostics nodeBuiltinImport:off - hashes the artifacts with node:crypto.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { LEGACY_IMPORT_COUNTS, LEGACY_IMPORT_STATUS } from "./legacyImport.ts";
import { B1_CASES, B1_MATRIX_SHA256 } from "./matrix.ts";
import { B1_PLACEHOLDERS } from "./placeholders.ts";

const MANIFEST = "manifest.json";

interface Manifest {
  readonly matrixSha256: string;
  readonly artifacts: ReadonlyArray<{ readonly path: string; readonly sha256: string }>;
}

it.layer(NodeServices.layer)("B1 fixture manifest", (it) => {
  it.effect("lists every other artifact with its SHA-256 and the matrix it was built from", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = import.meta.dirname;
      const manifest = JSON.parse(yield* fs.readFileString(path.join(dir, MANIFEST))) as Manifest;
      assert.strictEqual(manifest.matrixSha256, B1_MATRIX_SHA256);
      const files = (yield* fs.readDirectory(dir)).filter((file) => file !== MANIFEST).toSorted();
      assert.deepStrictEqual(
        manifest.artifacts.map((artifact) => artifact.path),
        files,
      );
      for (const artifact of manifest.artifacts) {
        const bytes = yield* fs.readFile(path.join(dir, artifact.path));
        const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        assert.strictEqual(digest, artifact.sha256, artifact.path);
      }
    }),
  );
});

it("keeps the legacy import fixture blocked with the matrix's counts", () => {
  const counts = LEGACY_IMPORT_COUNTS;
  assert.strictEqual(LEGACY_IMPORT_STATUS.state, "blocked");
  assert.strictEqual(counts.readEntries + counts.unreadEntryIds.length, counts.entries);
  assert.strictEqual(counts.cursor, counts.readEntries);
  assert.strictEqual(
    counts.deliveredOutboxRows + counts.cancelledOutboxRows + counts.openOutboxRows,
    counts.outboxRows,
  );
  assert.strictEqual(counts.i4Entries, counts.entries + 2);
  assert.strictEqual(counts.i4UnreadEntries, counts.unreadEntryIds.length + 2);
});

it("ties every B1-only placeholder to matrix cases", () => {
  const cases = new Set<string>(B1_CASES);
  for (const placeholder of B1_PLACEHOLDERS) {
    assert.isNotEmpty(placeholder.cases, placeholder.name);
    for (const caseId of placeholder.cases) assert.isTrue(cases.has(caseId), caseId);
  }
});

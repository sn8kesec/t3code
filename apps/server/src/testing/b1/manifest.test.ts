// @effect-diagnostics nodeBuiltinImport:off - hashes the artifacts with node:crypto.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { OLD_CHIEF_SOURCE } from "./legacyImport.ts";
import { B1_CASES, B1_MATRIX_SHA256 } from "./matrix.ts";
import { B1_PLACEHOLDERS } from "./placeholders.ts";

const MANIFEST = "manifest.json";

interface Manifest {
  readonly matrixSha256: string;
  readonly legacySchema: {
    readonly commit: string;
    readonly files: ReadonlyArray<string>;
    readonly crossCheckCommit: string;
    readonly crossCheckFiles: ReadonlyArray<string>;
  };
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
      assert.deepStrictEqual(manifest.legacySchema, {
        commit: OLD_CHIEF_SOURCE.schemaCommit,
        files: OLD_CHIEF_SOURCE.schemaFiles,
        crossCheckCommit: OLD_CHIEF_SOURCE.crossCheckCommit,
        crossCheckFiles: OLD_CHIEF_SOURCE.crossCheckFiles,
      });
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

it("ties every B1-only placeholder to matrix cases", () => {
  const cases = new Set<string>(B1_CASES);
  for (const placeholder of B1_PLACEHOLDERS) {
    assert.isNotEmpty(placeholder.cases, placeholder.name);
    for (const caseId of placeholder.cases) assert.isTrue(cases.has(caseId), caseId);
  }
});

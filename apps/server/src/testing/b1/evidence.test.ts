import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  canonicalEvidence,
  compareEvidence,
  IGNORED_EVIDENCE_FIELDS,
  schemaDigest,
  writeEvidence,
} from "./evidence.ts";
import type { B1Evidence } from "./evidence.ts";
import { makeDisposableHome, openHome } from "./home.ts";
import { B1_FIXTURE_VERSION } from "./matrix.ts";

const sample = (digest: string): B1Evidence => ({
  build: "fixture-self-test",
  schemaDigest: digest,
  fixtureVersion: B1_FIXTURE_VERSION,
  caseId: "T3",
  variant: "retry-before-recovery",
  crashPoint: "after-commit",
  projections: {
    before: { receipts: 0 },
    afterReopen: { receipts: 1 },
    afterRecovery: [{ receipts: 1 }, { receipts: 1 }],
  },
  outbox: [{ effectId: "effect-1", state: "pending" }],
  receipts: [{ effectId: "effect-1" }],
  attempts: 1,
  effects: 1,
  decisionCount: 0,
  nextActor: "b1-lead",
  recordedAt: "2026-12-14T00:00:00.000Z",
  durationMs: 12,
  diagnosticLogCounters: { warnings: 0 },
});

it.layer(NodeServices.layer)("B1 evidence recorder", (it) => {
  it.effect("records every required field and compares all but the named ones", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* makeDisposableHome("evidence", "self-test");
      const digest = yield* schemaDigest.pipe(Effect.provide(openHome(home)));
      assert.match(digest, /^[0-9a-f]{64}$/);
      assert.strictEqual(yield* schemaDigest.pipe(Effect.provide(openHome(home))), digest);

      const evidence = sample(digest);
      const file = yield* writeEvidence(home.evidenceDir, evidence);
      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(file)), evidence);

      assert.deepStrictEqual(IGNORED_EVIDENCE_FIELDS, [
        "recordedAt",
        "durationMs",
        "diagnosticLogCounters",
      ]);
      const rerun: B1Evidence = {
        ...evidence,
        recordedAt: "2026-12-15T00:00:00.000Z",
        durationMs: 99,
        diagnosticLogCounters: { warnings: 3 },
      };
      assert.deepStrictEqual(compareEvidence(evidence, rerun), []);
      assert.strictEqual(canonicalEvidence(evidence), canonicalEvidence(rerun));

      assert.deepStrictEqual(compareEvidence(evidence, { ...evidence, attempts: 2 }), ["attempts"]);
      assert.deepStrictEqual(compareEvidence(evidence, { ...evidence, effects: 2 }), ["effects"]);
      assert.deepStrictEqual(
        compareEvidence(evidence, {
          ...evidence,
          projections: { ...evidence.projections, afterRecovery: [{ receipts: 1 }] },
        }),
        ["projections"],
      );
    }).pipe(Effect.scoped),
  );
});

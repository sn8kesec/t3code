// @effect-diagnostics nodeBuiltinImport:off - hashes the schema with node:crypto.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import type { B1Case } from "./matrix.ts";

export type Projection = Readonly<Record<string, unknown>>;

export interface B1Evidence {
  readonly build: string;
  readonly schemaDigest: string;
  readonly fixtureVersion: number;
  readonly caseId: B1Case;
  readonly variant: string;
  readonly crashPoint: string | null;
  readonly projections: {
    readonly before: Projection;
    readonly afterReopen: Projection;
    /** One per recovery run; the matrix repeats recovery twice. */
    readonly afterRecovery: ReadonlyArray<Projection>;
  };
  readonly outbox: ReadonlyArray<Projection>;
  readonly receipts: ReadonlyArray<Projection>;
  readonly attempts: number;
  readonly effects: number;
  readonly decisionCount: number;
  readonly nextActor: string | null;
  readonly recordedAt: string;
  readonly durationMs: number;
  readonly diagnosticLogCounters: Readonly<Record<string, number>>;
}

/** The only fields canonical comparison skips. Attempt and effect counts are always compared. */
export const IGNORED_EVIDENCE_FIELDS = [
  "recordedAt",
  "durationMs",
  "diagnosticLogCounters",
] as const satisfies ReadonlyArray<keyof B1Evidence>;

const stableJson = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : inner,
  );

export const canonicalEvidence = (evidence: B1Evidence) => {
  const canonical: Record<string, unknown> = { ...evidence };
  for (const field of IGNORED_EVIDENCE_FIELDS) delete canonical[field];
  return stableJson(canonical);
};

/** Top-level fields whose canonical values differ. Empty means the records match. */
export const compareEvidence = (left: B1Evidence, right: B1Evidence) => {
  const ignored = new Set<string>(IGNORED_EVIDENCE_FIELDS);
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys]
    .filter((key) => !ignored.has(key))
    .filter(
      (key) =>
        stableJson((left as unknown as Record<string, unknown>)[key]) !==
        stableJson((right as unknown as Record<string, unknown>)[key]),
    )
    .toSorted();
};

export const schemaDigest = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ type: string; name: string; sql: string | null }>`
    SELECT type, name, sql FROM sqlite_schema
    WHERE name NOT LIKE 'sqlite_%'
    ORDER BY type, name
  `;
  return NodeCrypto.createHash("sha256").update(stableJson(rows)).digest("hex");
});

export const writeEvidence = Effect.fn("B1.writeEvidence")(function* (
  dir: string,
  evidence: B1Evidence,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dir, `${evidence.caseId}.${evidence.variant}.json`);
  yield* fs.writeFileString(file, `${stableJson(evidence)}\n`);
  return file;
});

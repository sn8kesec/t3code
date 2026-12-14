/**
 * Says which migration history an exported schema has, before anything converts it. It
 * classifies anything it cannot place in the recorded histories as unknown.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import manifestJson from "./SchemaManifest.json" with { type: "json" };
import main123Json from "./SchemaManifest.main-123.json" with { type: "json" };
import oldChief126Json from "./SchemaManifest.old-chief-126.json" with { type: "json" };
import prefixesJson from "./SchemaManifest.prefixes.json" with { type: "json" };
import {
  digestObservedSchema,
  type ObservedSchema,
  SchemaManifest,
  verifyAgainstManifest,
} from "./SchemaManifest.ts";

/** What `SchemaManifest.prefixes.json` records: the export digest after each earlier migration. */
export const SchemaPrefixes = Schema.Struct({
  sourceCommit: Schema.String,
  digests: Schema.Array(Schema.Struct({ id: Schema.Number, digest: Schema.String })),
});

const decodeManifest = Schema.decodeSync(SchemaManifest);
const candidate = decodeManifest(manifestJson);
const candidateHead = Math.max(...candidate.ledger.map((entry) => entry.id));
/** The digest of the schema this build opens; a validated-store record must name the same one. */
export const PINNED_SCHEMA_DIGEST = candidate.digest;
/** Every point an upgrade to the candidate can have stopped at. */
export const prefixIds = candidate.ledger.map(({ id }) => id).filter((id) => id < candidateHead);
const prefixDigests = new Map(
  Schema.decodeSync(SchemaPrefixes)(prefixesJson).digests.map(({ id, digest }) => [id, digest]),
);

// Older histories with their own upgrade path. Each is data recorded from the build that wrote it.
const knownVariants = [
  { name: "main-123", manifest: decodeManifest(main123Json) },
  // The .22 and .23 Chief builds, which numbered Chief's migrations 123 to 126.
  {
    name: "old-chief-126",
    manifest: decodeManifest(oldChief126Json),
    caveat:
      "Recorded from the .22 source. The .23 build is source-commit-unverified: its commit 775705b8a9a9 is missing here, and its ledger and schema were read from the installed app.",
  },
];

// A file copy of the database alone can miss committed changes that are still in its WAL.
const COPY_METHODS = ["sqlite-backup", "vacuum-into"];

export type SchemaClassification =
  | "fresh"
  | "current"
  | "known-upgradable"
  | "partial"
  | "future"
  | "unknown"
  | "untrusted-copy";

export interface SchemaPreflight {
  readonly classification: SchemaClassification;
  /** The matched history's name, for `known-upgradable` only. */
  readonly variant: string | null;
  readonly reasons: ReadonlyArray<string>;
  /** Against the pinned candidate; null when the export was never looked at. */
  readonly differences: ReturnType<typeof verifyAgainstManifest> | null;
}

/**
 * The refusal for a copy the caller cannot vouch for, or null when `copiedWith` is one we take.
 * `empty-file` is taken only with `emptyFile`, from `isEmptyDatabaseFile`.
 */
export function refuseCopy(
  copiedWith: string | undefined,
  { emptyFile = false }: { readonly emptyFile?: boolean } = {},
): SchemaPreflight | null {
  if (copiedWith === "empty-file" ? emptyFile : COPY_METHODS.includes(copiedWith ?? ""))
    return null;
  return {
    classification: "untrusted-copy",
    variant: null,
    reasons: [
      `State that the copy was taken from the original with ${COPY_METHODS.join(" or ")}, or empty-file for a zero-byte database with nothing beside it; got ${copiedWith || "nothing"}.`,
    ],
    differences: null,
  };
}

/** Zero bytes, with no sidecar holding data: there is nothing a copy could have left behind. */
export const isEmptyDatabaseFile = Effect.fn("SchemaPreflight.isEmptyDatabaseFile")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (Number((yield* fs.stat(filePath)).size) !== 0) return false;
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = `${filePath}${suffix}`;
    if ((yield* fs.exists(sidecar)) && Number((yield* fs.stat(sidecar)).size) !== 0) return false;
  }
  return true;
});

const entryName = ({ id, name }: { readonly id: number; readonly name: string }) => `${id}_${name}`;

const describeDifferences = (differences: ReturnType<typeof verifyAgainstManifest>) => [
  ...differences.ledger.missing.map((entry) => `ledger is missing ${entryName(entry)}`),
  ...differences.ledger.extra.map((entry) => `ledger has extra ${entryName(entry)}`),
  ...differences.ledger.renamed.map(
    ({ id, expected, actual }) => `ledger id ${id} is ${actual}, expected ${expected}`,
  ),
  ...differences.duplicates.ledgerIds.map((id) => `ledger id ${id} is repeated`),
  ...differences.missing.map((object) => `missing ${object}`),
  ...differences.extra.map((object) => `extra ${object}`),
  ...differences.differing.map(({ object, parts }) => `different ${parts.join(", ")}: ${object}`),
  ...differences.duplicates.objects.map((object) => `repeated ${object}`),
  // Alone when only the order differs.
  ...(differences.digestMismatch ? ["digest mismatch between the export and the candidate"] : []),
];

/** Migrations an older build ran under other ids, and what that leaves the candidate to run. */
function describeRenumbering(ledger: ObservedSchema["ledger"]) {
  const renumbered = ledger.flatMap((entry) => {
    const now = candidate.ledger.find(({ name }) => name === entry.name);
    return now === undefined || now.id === entry.id
      ? []
      : [`${entryName(entry)} is the candidate's ${entryName(now)}`];
  });
  if (renumbered.length === 0) return [];
  const ran = new Set(ledger.map(({ name }) => name));
  const notRun = candidate.ledger
    .filter(({ name }) => !ran.has(name))
    .map((entry) => `candidate migration ${entryName(entry)} has not run`);
  return [...renumbered, ...notRun];
}

export function classifySchema(
  observed: ObservedSchema,
  {
    copiedWith,
    emptyFile = false,
  }: { readonly copiedWith: string | undefined; readonly emptyFile?: boolean },
): SchemaPreflight {
  const empty = observed.ledger.length === 0 && observed.objects.length === 0;
  const refusal = refuseCopy(copiedWith, { emptyFile: emptyFile && empty });
  if (refusal !== null) return refusal;
  return classifyInspectedSchema(observed);
}

/**
 * For a schema the caller read itself, through a private snapshot of the database and its WAL, so
 * no copy provenance applies.
 */
export function classifyInspectedSchema(observed: ObservedSchema): SchemaPreflight {
  const empty = observed.ledger.length === 0 && observed.objects.length === 0;
  const differences = verifyAgainstManifest(observed, candidate);
  const result = (
    classification: SchemaClassification,
    summary: string,
    variant: string | null = null,
  ): SchemaPreflight => ({
    classification,
    variant,
    reasons: [
      summary,
      ...(variant === null ? [] : describeRenumbering(observed.ledger)),
      ...describeDifferences(differences),
    ],
    differences,
  });

  if (digestObservedSchema(observed) !== observed.digest) {
    return result("unknown", "The export's digest is not the digest of its content.");
  }
  if (empty) {
    return result("fresh", "No ledger and no schema objects.");
  }
  if (differences.matches) return result("current", "Matches the pinned candidate exactly.");
  if (observed.ledger.some((entry) => entry.id > candidateHead)) {
    return result("future", `The ledger has ids past ${candidateHead}.`);
  }

  const known = knownVariants.find(
    ({ manifest }) => verifyAgainstManifest(observed, manifest).matches,
  );
  if (known !== undefined) {
    const caveat = "caveat" in known ? ` ${known.caveat}` : "";
    return result("known-upgradable", `Matches ${known.name} exactly.${caveat}`, known.name);
  }

  const head = observed.ledger.at(-1)?.id;
  if (head !== undefined && observed.digest === prefixDigests.get(head)) {
    return result("partial", `Matches the candidate's migrations through ${head} exactly.`);
  }
  return result("unknown", "Matches no recorded history; classify it by hand.");
}

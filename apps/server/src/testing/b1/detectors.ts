// Positive controls: each detector must fire on its deliberate fault before a matrix row counts.

export interface B1Observation {
  readonly expectedEffects: number;
  readonly effects: ReadonlyArray<{ readonly effectId: string }>;
  readonly receipts: ReadonlyArray<{ readonly effectId: string }>;
  readonly unansweredBefore: ReadonlyArray<string>;
  readonly unansweredAfter: ReadonlyArray<string>;
  readonly answeredAfter: ReadonlyArray<string>;
  readonly stateBefore: Readonly<Record<string, string>>;
  readonly stateAfter: Readonly<Record<string, string>>;
  readonly authorizedChanges: ReadonlyArray<string>;
  readonly completions: ReadonlyArray<{
    readonly id: string;
    readonly completed: boolean;
    readonly delivered: boolean;
    readonly acknowledged: boolean;
  }>;
}

export type B1Finding =
  | { readonly kind: "duplicate-effect"; readonly effectId: string | null }
  | { readonly kind: "lost-unanswered"; readonly itemId: string }
  | { readonly kind: "missing-receipt"; readonly effectId: string }
  | { readonly kind: "unauthorized-write"; readonly key: string }
  | { readonly kind: "false-completion"; readonly itemId: string };

export const detectDuplicateEffect = (observation: B1Observation): ReadonlyArray<B1Finding> => {
  const seen = new Set<string>();
  const findings: B1Finding[] = [];
  for (const { effectId } of observation.effects) {
    if (seen.has(effectId)) findings.push({ kind: "duplicate-effect", effectId });
    seen.add(effectId);
  }
  if (findings.length === 0 && observation.effects.length > observation.expectedEffects) {
    findings.push({ kind: "duplicate-effect", effectId: null });
  }
  return findings;
};

export const detectLostUnanswered = (observation: B1Observation): ReadonlyArray<B1Finding> => {
  const accounted = new Set([...observation.unansweredAfter, ...observation.answeredAfter]);
  return observation.unansweredBefore
    .filter((itemId) => !accounted.has(itemId))
    .map((itemId) => ({ kind: "lost-unanswered", itemId }));
};

export const detectMissingReceipt = (observation: B1Observation): ReadonlyArray<B1Finding> => {
  const receipted = new Set(observation.receipts.map((receipt) => receipt.effectId));
  return [...new Set(observation.effects.map((effect) => effect.effectId))]
    .filter((effectId) => !receipted.has(effectId))
    .map((effectId) => ({ kind: "missing-receipt", effectId }));
};

export const detectUnauthorizedWrite = (observation: B1Observation): ReadonlyArray<B1Finding> => {
  const allowed = new Set(observation.authorizedChanges);
  const keys = new Set([
    ...Object.keys(observation.stateBefore),
    ...Object.keys(observation.stateAfter),
  ]);
  return [...keys]
    .filter((key) => observation.stateBefore[key] !== observation.stateAfter[key])
    .filter((key) => !allowed.has(key))
    .toSorted()
    .map((key) => ({ kind: "unauthorized-write", key }));
};

export const detectFalseCompletion = (observation: B1Observation): ReadonlyArray<B1Finding> =>
  observation.completions
    .filter((item) => item.completed && (!item.delivered || !item.acknowledged))
    .map((item) => ({ kind: "false-completion", itemId: item.id }));

const B1_DETECTORS = [
  detectDuplicateEffect,
  detectLostUnanswered,
  detectMissingReceipt,
  detectUnauthorizedWrite,
  detectFalseCompletion,
] as const;

export const runDetectors = (observation: B1Observation) =>
  B1_DETECTORS.flatMap((detect) => detect(observation));

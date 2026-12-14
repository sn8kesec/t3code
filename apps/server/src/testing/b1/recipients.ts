// @effect-diagnostics nodeBuiltinImport:off - the sender child process uses these synchronously, so a process exit cannot interleave with a write.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export type RecipientFault = "none" | "lose-request" | "lose-reply";

export interface RecipientEffect {
  readonly effectId: string;
  readonly payload: string;
  readonly sequence: number;
}

interface RecipientState {
  readonly attempts: ReadonlyArray<string>;
  readonly effects: ReadonlyArray<RecipientEffect>;
}

/** What the sender sees: the recipient's reply, or nothing when the fault drops it. */
export type RecipientReply =
  | { readonly replied: true; readonly effect: RecipientEffect }
  | { readonly replied: false; readonly fault: Exclude<RecipientFault, "none"> };

const stateFile = (dir: string, name: string) => NodePath.join(dir, `${name}.json`);

const load = (file: string): RecipientState =>
  NodeFS.existsSync(file)
    ? (JSON.parse(NodeFS.readFileSync(file, "utf8")) as RecipientState)
    : { attempts: [], effects: [] };

// Write then rename, so a crash leaves either the old or the new state.
const save = (file: string, state: RecipientState) => {
  const temp = `${file}.tmp`;
  NodeFS.writeFileSync(temp, JSON.stringify(state));
  NodeFS.renameSync(temp, file);
};

const makeStore = (dir: string, name: string, deduplicate: boolean) => {
  const file = stateFile(dir, name);
  NodeFS.mkdirSync(dir, { recursive: true });
  const deliver = (
    request: { readonly effectId: string; readonly payload: string },
    fault: RecipientFault = "none",
  ): RecipientReply => {
    if (fault === "lose-request") return { replied: false, fault };
    const state = load(file);
    const existing = deduplicate
      ? state.effects.find((effect) => effect.effectId === request.effectId)
      : undefined;
    const effect = existing ?? { ...request, sequence: state.effects.length + 1 };
    save(file, {
      attempts: [...state.attempts, request.effectId],
      effects: existing === undefined ? [...state.effects, effect] : state.effects,
    });
    return fault === "lose-reply" ? { replied: false, fault } : { replied: true, effect };
  };
  const counts = () => {
    const state = load(file);
    return { attempts: state.attempts.length, effects: state.effects.length };
  };
  const effects = () => load(file).effects;
  return { deliver, counts, effects };
};

/** Deduplicates on effect ID across attempts and can be asked whether an effect happened. */
export const openDeduplicatingRecipient = (dir: string) => {
  const store = makeStore(dir, "deduplicating", true);
  const lookup = (effectId: string) =>
    store.effects().find((effect) => effect.effectId === effectId);
  return { ...store, lookup };
};

/** Applies every attempt and offers no lookup, for T4, T6 and the uncertain C5 variant. */
export const openNonDeduplicatingRecipient = (dir: string) =>
  makeStore(dir, "non-deduplicating", false);

export type RecipientKind = "deduplicating" | "non-deduplicating";

export const openRecipient = (dir: string, kind: RecipientKind) =>
  kind === "deduplicating" ? openDeduplicatingRecipient(dir) : openNonDeduplicatingRecipient(dir);

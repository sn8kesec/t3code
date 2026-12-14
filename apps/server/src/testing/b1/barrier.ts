// @effect-diagnostics nodeBuiltinImport:off - writes the exit marker with a blocking write before process.exit.
import * as NodeFS from "node:fs";

import * as DateTime from "effect/DateTime";

export const B1_CRASH_ENV = "T3_B1_CRASH_AT";
export const B1_CRASH_EXIT_CODE = 86;
export const crashMarker = (name: string) => `b1-crash-barrier:${name}`;

/**
 * Exits the process when `name` is the barrier the test chose. A process exit, unlike a thrown
 * error, gives no transaction a chance to roll back or commit on the way out.
 */
export const crashBarrier = (name: string, crashAt = process.env[B1_CRASH_ENV]) => {
  if (crashAt !== name) return;
  NodeFS.writeSync(2, `${crashMarker(name)}\n`);
  process.exit(B1_CRASH_EXIT_CODE);
};

/** A clock that moves only when the test moves it. */
export const makeControlledClock = (startMs: number) => {
  let nowMs = startMs;
  return {
    now: () => nowMs,
    iso: () => DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
    advance: (ms: number) => {
      if (ms < 0) throw new Error("A controlled clock only moves forward.");
      nowMs += ms;
      return nowMs;
    },
  };
};

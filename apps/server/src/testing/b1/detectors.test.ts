import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  detectDuplicateEffect,
  detectFalseCompletion,
  detectLostUnanswered,
  detectMissingReceipt,
  detectUnauthorizedWrite,
  runDetectors,
} from "./detectors.ts";
import type { B1Observation } from "./detectors.ts";
import { makeDisposableHome } from "./home.ts";
import { openDeduplicatingRecipient, openNonDeduplicatingRecipient } from "./recipients.ts";

const request = { effectId: "effect-1", payload: "answer" };

// A clean run against a working recipient: one answer delivered, receipted and acknowledged.
const cleanObservation = (recipientsDir: string): B1Observation => {
  const recipient = openDeduplicatingRecipient(recipientsDir);
  recipient.deliver(request);
  return {
    expectedEffects: 1,
    effects: recipient.effects(),
    receipts: [{ effectId: request.effectId }],
    unansweredBefore: ["question-1", "question-2"],
    unansweredAfter: ["question-2"],
    answeredAfter: ["question-1"],
    stateBefore: { "wait:a": "open", "wait:b": "open" },
    stateAfter: { "wait:a": "answered", "wait:b": "open" },
    authorizedChanges: ["wait:a"],
    completions: [{ id: "wait:a", completed: true, delivered: true, acknowledged: true }],
  };
};

it.layer(NodeServices.layer)("B1 positive-control detectors", (it) => {
  it.effect("stays quiet on a clean run and each detector fires on its deliberate fault", () =>
    Effect.gen(function* () {
      const home = yield* makeDisposableHome("controls", "self-test");
      const clean = cleanObservation(home.recipientsDir);
      assert.deepStrictEqual(runDetectors(clean), []);

      const duplicating = openNonDeduplicatingRecipient(home.recipientsDir);
      duplicating.deliver(request);
      duplicating.deliver(request);
      const duplicate = { ...clean, effects: duplicating.effects() };
      assert.deepStrictEqual(detectDuplicateEffect(duplicate), [
        { kind: "duplicate-effect", effectId: "effect-1" },
      ]);
      assert.deepStrictEqual(
        detectDuplicateEffect({
          ...clean,
          effects: [{ effectId: "effect-1" }, { effectId: "effect-2" }],
        }),
        [{ kind: "duplicate-effect", effectId: null }],
      );

      const lost = { ...clean, unansweredAfter: [] };
      assert.deepStrictEqual(detectLostUnanswered(lost), [
        { kind: "lost-unanswered", itemId: "question-2" },
      ]);

      const missing = { ...clean, receipts: [] };
      assert.deepStrictEqual(detectMissingReceipt(missing), [
        { kind: "missing-receipt", effectId: "effect-1" },
      ]);

      const unauthorized = { ...clean, stateAfter: { ...clean.stateAfter, "wait:b": "closed" } };
      assert.deepStrictEqual(detectUnauthorizedWrite(unauthorized), [
        { kind: "unauthorized-write", key: "wait:b" },
      ]);

      const deliveredOnly = {
        ...clean,
        completions: [{ id: "wait:a", completed: true, delivered: true, acknowledged: false }],
      };
      assert.deepStrictEqual(detectFalseCompletion(deliveredOnly), [
        { kind: "false-completion", itemId: "wait:a" },
      ]);

      const undelivered = {
        ...clean,
        completions: [{ id: "wait:a", completed: true, delivered: false, acknowledged: true }],
      };
      assert.deepStrictEqual(detectFalseCompletion(undelivered), [
        { kind: "false-completion", itemId: "wait:a" },
      ]);
      // Negative control: delivered and pending acknowledgement, but not claimed complete.
      const pending = {
        ...clean,
        completions: [{ id: "wait:a", completed: false, delivered: true, acknowledged: false }],
      };
      assert.deepStrictEqual(detectFalseCompletion(pending), []);

      for (const faulty of [duplicate, lost, missing, unauthorized, deliveredOnly, undelivered]) {
        assert.strictEqual(runDetectors(faulty).length, 1);
      }
    }).pipe(Effect.scoped),
  );
});

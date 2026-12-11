import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import { ChiefInbox } from "./ChiefInbox.ts";

const designationEvents = new Set<OrchestrationV2DomainEvent["type"]>([
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.metadata-updated",
]);

// Archiving, deleting or renaming the designated thread writes nothing to the inbox.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const inbox = yield* ChiefInbox;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        designationEvents.has(event.type) ? inbox.refresh : Effect.void,
      ),
    );
  }),
);

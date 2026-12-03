import type { ProjectId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

import { resolveProjectLeadModel } from "../orchestration-v2/ProjectLeads.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "./ProjectService.ts";

export const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const resolveLeadModel = Effect.fn("ProjectLeadProvisioning.resolveLeadModel")(function* (
    project: Pick<ProjectStore.ProjectRow, "projectId" | "workspaceRoot" | "defaultModelSelection">,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectService.ProjectOperationError({
            operation: "update-lead",
            projectId: project.projectId,
            cause,
          }),
      ),
    );
    return yield* resolveProjectLeadModel(
      settings,
      project,
      yield* providerRegistry.getProviders,
      providerRegistry.runtimeModeLimits,
      serverSettings.managedPolicy?.limits?.maxRuntimeMode,
    );
  });

  const provisionLeadAfterCreate = Effect.fn("ProjectLeadProvisioning.provisionLeadAfterCreate")(
    function* (projectId: ProjectId) {
      const lead = yield* projects.ensureLead({ projectId, resolveModel: resolveLeadModel });
      if (lead.state === "eligible") {
        yield* Effect.logWarning("No eligible model for the new project's Lead", { projectId });
      }
    },
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Unable to provision the new project's Lead", cause),
    ),
  );

  return { resolveLeadModel, provisionLeadAfterCreate };
});

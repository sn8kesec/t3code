import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { projectLeadTarget } from "@t3tools/client-runtime/state/project-grouping";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { useEnvironments } from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";

export type AddProjectTarget = Pick<EnvironmentOption, "environmentId" | "label" | "machine">;

/**
 * Connected machines that can clone or register a checkout of this project.
 * `projectEnvironments` is the current machine list from `useLogicalProjectEnvironments`.
 */
export function useAddProjectTargets(
  project: EnvironmentProject | null,
  projectEnvironments: readonly Pick<EnvironmentOption, "environmentId">[] | undefined,
): readonly AddProjectTarget[] {
  const { environments } = useEnvironments();
  const canClone = useEnvironmentsWithScope(environments, AuthSourceControlWriteScope);
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const operable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  if (!project || project.isScratch) return [];
  const home = projectLeadTarget(project);
  const homeSupportsAssociation = environments.some(
    (environment) =>
      environment.environmentId === home.environmentId &&
      environment.serverConfig?.environment.capabilities.projectAssociations === true,
  );
  const hasRemote = !!project.repositoryIdentity?.locator.remoteUrl;
  const hasProject = new Set([
    project.environmentId,
    ...(projectEnvironments ?? []).map((env) => env.environmentId),
  ]);
  return environments
    .filter(
      (environment) =>
        !hasProject.has(environment.environmentId) &&
        (hasRemote
          ? canClone.has(environment.environmentId)
          : homeSupportsAssociation &&
            environment.serverConfig?.environment.capabilities.projectAssociations === true) &&
        (!(
          homeSupportsAssociation &&
          environment.serverConfig?.environment.capabilities.projectAssociations === true
        ) ||
          (writable.has(home.environmentId) &&
            operable.has(home.environmentId) &&
            writable.has(environment.environmentId) &&
            operable.has(environment.environmentId))) &&
        canCreateProjectInEnvironment(environment.connection.phase) &&
        environment.serverConfig !== null,
    )
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      machine: resolveEnvironmentMachineKind(environment.serverConfig),
    }))
    .toSorted((a, b) => a.label.localeCompare(b.label));
}

import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  CommandId,
  type ProjectAssociationRequest,
} from "@t3tools/contracts";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { randomUUID } from "../../lib/utils";
import { reportProjectFailure } from "../../hooks/useProjectGroupUpdate";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

export function ProjectAssociationControls({ project }: { readonly project: EnvironmentProject }) {
  const gt = useGT();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const operable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const getLead = useAtomCommand(projectEnvironment.getLead, { reportFailure: false });
  const change = useAtomCommand(projectEnvironment.changeAssociation, { reportFailure: false });
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const source = environments.find(
    (environment) => environment.environmentId === project.environmentId,
  );
  const attached = project.association?.state === "attached" ? project.association : null;
  const pendingMembers = project.pendingMembers ?? [];
  const detachedMembers = (project.confirmedMembers ?? []).filter(({ member, requestId }) =>
    projects.some(
      (candidate) =>
        candidate.environmentId === member.environmentId &&
        candidate.id === member.projectId &&
        candidate.association?.requestId !== requestId,
    ),
  );
  const candidates = projects.filter(
    (candidate) =>
      candidate.environmentId !== project.environmentId &&
      candidate.archivedAt == null &&
      !candidate.isScratch &&
      (candidate.association == null ||
        (candidate.association.state === "attached" &&
          candidate.association.home.environmentId === project.environmentId &&
          candidate.association.home.projectId === project.id)) &&
      writable.has(candidate.environmentId) &&
      operable.has(candidate.environmentId) &&
      environments.some(
        (environment) =>
          environment.environmentId === candidate.environmentId &&
          environment.connection.phase === "connected" &&
          environment.serverConfig?.environment.capabilities.projectAssociations === true,
      ),
  );
  const selected = candidates.find(
    (candidate) =>
      scopedProjectKey(scopeProjectRef(candidate.environmentId, candidate.id)) === selectedKey,
  );

  if (
    project.isScratch ||
    source?.serverConfig?.environment.capabilities.projectAssociations !== true ||
    !writable.has(project.environmentId) ||
    !operable.has(project.environmentId)
  )
    return null;

  const update = async (target: EnvironmentProject | null) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    const failure = gt("Could not link the project checkout");
    const run = async () => {
      if (attached !== null) {
        const detached = await change({
          environmentId: project.environmentId,
          input: { ...attached, action: "detachMember" },
        });
        if (detached._tag !== "Success") {
          reportProjectFailure(gt("Could not unlink the project checkout"), detached);
          return;
        }
        if (
          writable.has(attached.home.environmentId) &&
          operable.has(attached.home.environmentId)
        ) {
          const closed = await change({
            environmentId: attached.home.environmentId,
            input: { ...attached, action: "closeHome" },
          });
          if (closed._tag !== "Success")
            reportProjectFailure(gt("Could not update the home project"), closed);
        }
        return;
      }
      if (target === null) return;
      const request: ProjectAssociationRequest = {
        requestId: CommandId.make(randomUUID()),
        home: scopeProjectRef(project.environmentId, project.id),
        member: scopeProjectRef(target.environmentId, target.id),
      };
      const home = await getLead({
        environmentId: project.environmentId,
        input: { projectId: project.id },
      });
      if (home._tag !== "Success") return reportProjectFailure(failure, home);
      const member = await getLead({
        environmentId: target.environmentId,
        input: { projectId: target.id },
      });
      if (member._tag !== "Success") return reportProjectFailure(failure, member);
      const reservation = await change({
        environmentId: project.environmentId,
        input: { ...request, action: "reserve", leadRevision: home.value.revision },
      });
      if (reservation._tag !== "Success") return reportProjectFailure(failure, reservation);
      const confirmedRequest = { ...request, requestId: reservation.value.requestId };
      const destination = await change({
        environmentId: target.environmentId,
        input: { ...confirmedRequest, action: "attach", leadRevision: member.value.revision },
      });
      if (destination._tag !== "Success") return reportProjectFailure(failure, destination);
      const confirmed = await change({
        environmentId: project.environmentId,
        input: { ...confirmedRequest, action: "confirm" },
      });
      if (confirmed._tag !== "Success") return reportProjectFailure(failure, confirmed);
      setSelectedKey(null);
    };
    await run()
      .catch(() => {
        toastManager.add({ type: "error", title: failure });
      })
      .finally(() => {
        busy.current = false;
        setPending(false);
      });
  };

  const reconcile = async (
    request: ProjectAssociationRequest,
    action: "confirm" | "cancelMember" | "closeHome",
  ) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    const failure = gt("Could not reconcile the project checkout");
    const run = async () => {
      if (action === "cancelMember") {
        const terminal = await change({
          environmentId: request.member.environmentId,
          input: { ...request, action },
        });
        if (terminal._tag !== "Success") return reportProjectFailure(failure, terminal);
        if (terminal.value.state === "attached") {
          toastManager.add({
            type: "error",
            title: gt("Finish linking this checkout before unlinking it."),
          });
          return;
        }
      }
      const result = await change({
        environmentId: request.home.environmentId,
        input: { ...request, action: action === "confirm" ? "confirm" : "closeHome" },
      });
      if (result._tag !== "Success") reportProjectFailure(failure, result);
    };
    await run()
      .catch(() => {
        toastManager.add({ type: "error", title: failure });
      })
      .finally(() => {
        busy.current = false;
        setPending(false);
      });
  };

  if (attached !== null) {
    return (
      <Button size="sm" variant="outline" disabled={pending} onClick={() => void update(null)}>
        <T>Unlink checkout</T>
      </Button>
    );
  }
  if (candidates.length === 0 && pendingMembers.length === 0 && detachedMembers.length === 0)
    return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {pendingMembers.map((request) => {
        const target = environments.find(
          (environment) => environment.environmentId === request.member.environmentId,
        );
        const destination = projects.find(
          (candidate) =>
            candidate.environmentId === request.member.environmentId &&
            candidate.id === request.member.projectId,
        );
        const label = target
          ? settingsScopeEnvironmentLabel(target, environments)
          : request.member.environmentId;
        return (
          <div className="flex w-full flex-wrap items-center gap-2" key={request.requestId}>
            <span className="text-sm">
              {destination?.title ?? project.title} · {label}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={pending || destination?.association?.requestId !== request.requestId}
              onClick={() => void reconcile(request, "confirm")}
            >
              <T>Finish linking</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={
                pending ||
                !writable.has(request.member.environmentId) ||
                !operable.has(request.member.environmentId)
              }
              onClick={() => void reconcile(request, "cancelMember")}
            >
              <T>Cancel pending link</T>
            </Button>
          </div>
        );
      })}
      {detachedMembers.map((request) => (
        <Button
          key={request.requestId}
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => void reconcile(request, "closeHome")}
        >
          <T>Finish unlinking</T>
        </Button>
      ))}
      {candidates.length > 0 ? (
        <>
          <Select
            value={selectedKey}
            onValueChange={(value) => setSelectedKey(value as string | null)}
          >
            <SelectTrigger size="sm" aria-label={gt("Choose a checkout to link")}>
              <SelectValue placeholder={gt("Choose a checkout to link")} />
            </SelectTrigger>
            <SelectPopup>
              {candidates.map((candidate) => {
                const key = scopedProjectKey(
                  scopeProjectRef(candidate.environmentId, candidate.id),
                );
                const environment = environments.find(
                  (entry) => entry.environmentId === candidate.environmentId,
                );
                const label = environment
                  ? settingsScopeEnvironmentLabel(environment, environments)
                  : candidate.environmentId;
                return (
                  <SelectItem key={key} value={key}>
                    {candidate.title} · {label} · {candidate.workspaceRoot}
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>
          <Button
            size="sm"
            variant="outline"
            disabled={pending || selected === undefined}
            onClick={() => void update(selected ?? null)}
          >
            <T>Link checkout</T>
          </Button>
        </>
      ) : null}
    </div>
  );
}

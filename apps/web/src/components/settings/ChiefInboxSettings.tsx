import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { reportProjectFailure } from "../../hooks/useProjectGroupUpdate";
import { useProjects, useThreadShells } from "../../state/entities";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow } from "./settingsLayout";

export function ChiefInboxSettings() {
  const environment = usePrimaryEnvironment();
  const { scope } = useSettingsScope();
  return environment?.serverConfig?.environment.capabilities.chiefInbox === true &&
    scope.environmentIds.includes(environment.environmentId) ? (
    <ChiefInboxControls
      environmentId={environment.environmentId}
      supportsEnrollment={
        environment.serverConfig.environment.capabilities.chiefQuestionEnrollment === true
      }
    />
  ) : null;
}

function ChiefInboxControls({
  environmentId,
  supportsEnrollment,
}: {
  readonly environmentId: EnvironmentId;
  readonly supportsEnrollment: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const canWrite = useAtomValue(serverEnvironment.setChief.permissionAtom(environmentId));
  const { data } = useEnvironmentQuery(
    canWrite ? serverEnvironment.chiefInboxStatus({ environmentId, input: {} }) : null,
    useMessages(),
  );
  const setChief = useAtomCommand(serverEnvironment.setChief, { reportFailure: false });
  const threads = useThreadShells(data?.canDesignate === true);
  const [pending, setPending] = useState(false);

  if (data?.canDesignate !== true) return null;
  const candidates = threads.filter(
    (thread) =>
      thread.environmentId === environmentId &&
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      thread.linkOrigin === null,
  );

  const update = async (threadId: ThreadId | null) => {
    setPending(true);
    const result = await setChief({ environmentId, input: { threadId } });
    setPending(false);
    if (result._tag !== "Success")
      reportProjectFailure(gt("Could not update the Chief inbox"), result);
  };

  return (
    <>
      <SettingsRow
        {...setting("chief-inbox")}
        description={gt(
          "Threads can leave reports for Chief to read during an existing turn. Posting a report never starts a turn.",
        )}
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Select
              value={data.threadId}
              disabled={pending || candidates.length === 0}
              onValueChange={(value) => {
                if (value !== null) void update(value);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Choose the Chief thread")}>
                <SelectValue placeholder={gt("Choose the Chief thread")}>
                  {candidates.find((thread) => thread.id === data.threadId)?.title ??
                    (data.threadId === null
                      ? gt("Choose the Chief thread")
                      : gt("Chief thread unavailable"))}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {candidates.map((thread) => (
                  <SelectItem key={thread.id} value={thread.id}>
                    {thread.title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {data.threadId !== null ? (
              <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => void update(null)}
              >
                {gt("Clear Chief")}
              </Button>
            ) : null}
          </div>
        }
      />
      {supportsEnrollment ? (
        <ChiefQuestionEnrollmentControls environmentId={environmentId} chiefId={data.threadId} />
      ) : null}
    </>
  );
}

function ChiefQuestionEnrollmentControls({
  environmentId,
  chiefId,
}: {
  readonly environmentId: EnvironmentId;
  readonly chiefId: ThreadId | null;
}) {
  const gt = useGT();
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && !project.isScratch,
  );
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [pending, setPending] = useState(false);
  const canWrite = useAtomValue(
    serverEnvironment.setChiefQuestionEnrollment.permissionAtom(environmentId),
  );
  const setEnrollment = useAtomCommand(serverEnvironment.setChiefQuestionEnrollment, {
    reportFailure: false,
  });
  const selected = projects.find((project) => project.id === projectId);
  const input = canWrite && selected ? { environmentId, projectId: selected.id } : null;
  const { data, error, refresh } = useEnvironmentQuery(
    input === null ? null : serverEnvironment.chiefQuestionEnrollment({ environmentId, input }),
  );
  const previousChief = useRef(chiefId);
  const hasSelection = input !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The server's eligibility query depends on a separate designation stream.
  useEffect(() => {
    if (previousChief.current === chiefId) return;
    previousChief.current = chiefId;
    if (hasSelection) refresh();
  }, [chiefId, hasSelection, refresh]);

  if (!canWrite) return null;
  const update = async (enrolled: boolean) => {
    if (input === null || pending) return;
    setPending(true);
    const result = await setEnrollment({ environmentId, input: { ...input, enrolled } });
    refresh();
    setPending(false);
    if (result._tag !== "Success")
      reportProjectFailure(gt("Could not change Chief question enrollment"), result);
  };

  return (
    <SettingsRow
      title={gt("Chief questions by project")}
      description={
        error ??
        (data?.canEnroll === false && !data.enrolled
          ? gt("To enroll, enable Chief coordination and assign an active Chief and project Lead.")
          : gt("Send eligible questions from the project Lead and its workers to Chief."))
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Select
            value={projectId}
            onValueChange={setProjectId}
            disabled={pending || projects.length === 0}
          >
            <SelectTrigger size="sm" aria-label={gt("Project for Chief questions")}>
              <SelectValue placeholder={gt("Choose a project")}>{selected?.title}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {projects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Switch
            aria-label={gt("Route project questions to Chief")}
            checked={data?.enrolled ?? false}
            // Without a loaded project the switch must not read as "off".
            mixed={data === null}
            disabled={
              pending || data === null || (!data.enrolled && (chiefId === null || !data.canEnroll))
            }
            onCheckedChange={(enrolled) => void update(enrolled)}
          />
        </div>
      }
    />
  );
}

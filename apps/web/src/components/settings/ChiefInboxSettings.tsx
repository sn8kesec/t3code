import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { reportProjectFailure } from "../../hooks/useProjectGroupUpdate";
import { useThreadShells } from "../../state/entities";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow } from "./settingsLayout";

export function ChiefInboxSettings() {
  const environment = usePrimaryEnvironment();
  const { scope } = useSettingsScope();
  return environment?.serverConfig?.environment.capabilities.chiefInbox === true &&
    scope.environmentIds.includes(environment.environmentId) ? (
    <ChiefInboxControls environmentId={environment.environmentId} />
  ) : null;
}

function ChiefInboxControls({ environmentId }: { readonly environmentId: EnvironmentId }) {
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
  // An archived, deleted or linked Chief still holds the designation and must stay clearable.
  const designatedId =
    data.designation === undefined
      ? data.threadId
      : data.designation.state === "none"
        ? null
        : data.designation.threadId;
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
    <SettingsRow
      {...setting("chief-inbox")}
      description={gt(
        "Threads can leave reports for Chief to read during an existing turn. Posting a report never starts a turn.",
      )}
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Select
            value={designatedId}
            disabled={pending || candidates.length === 0}
            onValueChange={(value) => {
              if (value !== null) void update(value);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Choose the Chief thread")}>
              <SelectValue placeholder={gt("Choose the Chief thread")}>
                {candidates.find((thread) => thread.id === designatedId)?.title ??
                  (designatedId === null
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
          {designatedId !== null ? (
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
  );
}

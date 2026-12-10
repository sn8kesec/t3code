import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { useThreadShells } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** Every stored link, including one whose supervisor no longer shows it, so it can be removed. */
export function SupervisedThreadsSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope } = useSettingsScope();
  const threads = useThreadShells();
  const linked = threads.filter(
    (thread) =>
      thread.supervisorThreadId !== undefined &&
      thread.archivedAt === null &&
      scope.environmentIds.includes(thread.environmentId),
  );

  return (
    <SettingsSection title={gt("Supervised threads")} hideTitle>
      <SettingsRow
        {...setting("supervised-threads")}
        description={
          linked.length === 0
            ? gt('No threads are supervised. Use "Supervised by" in a thread\'s menu.')
            : gt("These threads are listed under another thread in the sidebar.")
        }
      >
        {linked.length === 0 ? null : (
          <ul className="mt-3 flex flex-col gap-2 pb-3">
            {linked.map((thread) => (
              <SupervisedThreadRow
                key={`${thread.environmentId}:${thread.id}`}
                thread={thread}
                supervisorTitle={
                  threads.find(
                    (other) =>
                      other.environmentId === thread.environmentId &&
                      other.id === thread.supervisorThreadId,
                  )?.title
                }
              />
            ))}
          </ul>
        )}
      </SettingsRow>
    </SettingsSection>
  );
}

function SupervisedThreadRow({
  thread,
  supervisorTitle,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly supervisorTitle: string | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const setSupervisor = useOrchestrationCommand(threadEnvironment.setSupervisor, {
    reportFailure: false,
  });

  const remove = async () => {
    const result = await setSupervisor({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, supervisorThreadId: null },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to set supervisor"),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
            gt("An error occurred."),
        }),
      );
    }
  };

  return (
    <li className="flex items-center justify-between gap-2">
      <span className="min-w-0 truncate text-sm">
        {thread.title}
        <span className="ms-2 text-secondary-label text-xs">
          {supervisorTitle === undefined
            ? gt("Supervised by an unavailable thread")
            : gt("Supervised by {title}", { title: supervisorTitle })}
        </span>
      </span>
      <Button variant="outline" size="sm" disabled={!canOperate} onClick={() => void remove()}>
        {gt("Remove")}
      </Button>
    </li>
  );
}

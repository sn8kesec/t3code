import {
  type AgentActivityFilter,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  isListedThreadLineage,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { useQuietThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

type FilterMode = AgentActivityFilter["mode"];

/**
 * Chooses which of this host's top-level threads reach mobile alerts, widgets and live activity.
 * The selection is by thread ID; the Chief preset copies the current Chief once.
 */
export function AgentActivityFilterControl({
  environmentId,
  value,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly value: AgentActivityFilter;
  readonly disabled: boolean;
  readonly onChange: (filter: AgentActivityFilter) => void;
}) {
  const gt = useGT();
  const threads = useQuietThreadShells();
  const canReadOrchestration = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const { data: chiefStatus } = useEnvironmentQuery(
    canReadOrchestration ? serverEnvironment.chiefInboxStatus({ environmentId, input: {} }) : null,
  );
  const candidates = new Map(
    threads
      .filter(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.archivedAt === null &&
          thread.deletedAt === null &&
          isListedThreadLineage(thread.lineage),
      )
      .map((thread) => [thread.id, thread] as const),
  );
  const selectedIds = value.mode === "selected" ? value.threads.map((t) => t.threadId) : [];
  const selected = new Set(selectedIds);
  const titleOf = (threadId: ThreadId) =>
    candidates.get(threadId)?.title ?? gt("Unavailable thread");
  const addable = [...candidates.values()].filter((thread) => !selected.has(thread.id));
  const chiefThreadId =
    chiefStatus?.threadId != null && candidates.has(chiefStatus.threadId)
      ? chiefStatus.threadId
      : null;
  const select = (threadIds: ReadonlyArray<ThreadId>) =>
    onChange({
      mode: "selected",
      threads: threadIds.map((threadId) => ({ environmentId, threadId })),
    });
  const modeLabels: Record<FilterMode, string> = {
    all: gt("All threads"),
    selected: gt("Selected threads"),
    none: gt("None", { $context: "publish no threads to mobile devices" }),
  };

  return (
    <div className="mt-3 space-y-2" data-testid="agent-activity-filter">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">{gt("Threads to publish")}</span>
        <Select
          value={value.mode}
          disabled={disabled}
          onValueChange={(mode) => {
            if (mode === null || mode === value.mode) return;
            onChange(mode === "selected" ? { mode, threads: [] } : { mode });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt("Threads to publish")}>
            <SelectValue>{modeLabels[value.mode]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {(["all", "selected", "none"] as const).map((mode) => (
              <SelectItem key={mode} value={mode}>
                {modeLabels[mode]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || chiefThreadId === null}
          title={
            chiefThreadId === null ? gt("No Chief thread is designated on this host.") : undefined
          }
          onClick={() => {
            if (chiefThreadId !== null) select([chiefThreadId]);
          }}
        >
          {gt("Chief only")}
        </Button>
      </div>
      {chiefThreadId === null ? (
        <p className="text-xs text-muted-foreground">
          {gt("Chief only needs a Chief thread designated on this host.")}
        </p>
      ) : null}
      {value.mode === "selected" ? (
        <div className="space-y-1.5">
          {selectedIds.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {gt("No threads selected, so nothing is published.")}
            </p>
          ) : (
            <ul className="flex flex-wrap gap-1.5" aria-label={gt("Selected threads")}>
              {selectedIds.map((threadId) => (
                <li
                  key={threadId}
                  className="flex min-w-0 max-w-full items-center gap-1 rounded-md border px-2 py-0.5 text-xs"
                >
                  <span className="truncate">{titleOf(threadId)}</span>
                  <Button
                    size="icon-tiny"
                    variant="ghost"
                    disabled={disabled}
                    aria-label={gt("Remove {title}", { title: titleOf(threadId) })}
                    onClick={() => select(selectedIds.filter((id) => id !== threadId))}
                  >
                    <XIcon />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <Select
            value={null}
            disabled={disabled || addable.length === 0}
            onValueChange={(threadId) => {
              if (threadId !== null) select([...selectedIds, threadId]);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Add a thread")}>
              <SelectValue placeholder={gt("Add a thread")}>{gt("Add a thread")}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {addable.map((thread) => (
                <SelectItem key={thread.id} value={thread.id}>
                  {thread.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {gt(
          "Applies to every phone and tablet linked to this host, for push alerts, widgets and live activity together. Each host has its own filter. The iOS widget can show a removed thread until it next refreshes.",
        )}
      </p>
    </div>
  );
}

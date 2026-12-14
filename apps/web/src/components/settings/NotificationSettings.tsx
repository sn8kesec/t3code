import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import type { CompletionAlertScope, NotificationOverrides } from "@t3tools/contracts/settings";
import { type RefObject, useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import {
  blockedNotificationReasonLabel,
  blockedNotificationReasons,
  readNotificationPermission,
  showNotificationSaveFailure,
} from "../../notificationOverrideActions";
import { resetNotificationOverrides, setNotificationOverride } from "../../notificationOverrides";
import { useProjects, useThreadShells } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  isNotificationAudioReady,
  NOTIFICATION_MODE_LABELS,
  prepareNotificationAudio,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { notificationLevelLabel } from "../notificationOverrideMenu.logic";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  notificationOverrideRows,
  type NotificationOverrideRow,
} from "./notificationOverrideRows.logic";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function NotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const updateSettings = useUpdateScopedSettings();
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);

  return (
    <SettingsRow
      {...searchableSetting("thread-notifications")}
      description={
        permissionMessage ??
        gt(
          "System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while T3 Code is open. Off silences everything, including in-app notifications and project or thread levels.",
        )
      }
      control={
        <Select
          value={mode}
          disabled={requesting}
          onValueChange={async (value) => {
            if (
              value !== "off" &&
              value !== "notifications" &&
              value !== "sound" &&
              value !== "notifications-and-sound"
            )
              return;
            setPermissionMessage(null);
            if (hasNotificationSound(value)) unlockNotificationAudio();
            if (hasDesktopNotifications(value)) {
              if (typeof Notification === "undefined" || !window.isSecureContext) {
                setPermissionMessage(
                  gt(
                    "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.",
                  ),
                );
                return;
              }
              setRequesting(true);
              const permission = await settlePromise(() => Notification.requestPermission());
              setRequesting(false);
              if (permission._tag === "Failure") {
                setPermissionMessage(
                  gt(
                    "Notifications are unavailable in this browser. Sound only is still available.",
                  ),
                );
                return;
              }
              if (permission.value !== "granted") {
                setPermissionMessage(
                  gt(
                    "Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.",
                  ),
                );
                return;
              }
            }
            updateSettings({ notificationMode: value });
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-56"
            aria-label={gt("Thread notifications")}
          >
            <SelectValue>{m(NOTIFICATION_MODE_LABELS[mode])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(NOTIFICATION_MODE_LABELS).map(([value, label]) => (
              <SelectItem key={value} hideIndicator value={value}>
                {m(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const COMPLETION_ALERT_SCOPE_LABELS = {
  all: msg("All threads", { $context: "which finished threads raise completion alerts" }),
  "chief-and-leads": msg("Chief and project leads only"),
} satisfies Record<CompletionAlertScope, string>;

/** Which successful completions alert; failures, approvals and input requests are unaffected. */
export function CompletionAlertScopeSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const scope = useScopedSettings((settings) => settings.completionAlertScope);
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      {...searchableSetting("completion-alert-scope")}
      description={gt(
        "Which finished threads alert you. Chief and project leads only keeps completion alerts for the designated Chief thread and each project's current lead. Failures, approvals and input requests still alert from every thread.",
      )}
      control={
        <Select
          value={scope}
          onValueChange={(value) => {
            if (value === "all" || value === "chief-and-leads") {
              updateSettings({ completionAlertScope: value });
            }
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt("Completion alerts")}>
            <SelectValue>{m(COMPLETION_ALERT_SCOPE_LABELS[scope])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(COMPLETION_ALERT_SCOPE_LABELS).map(([value, label]) => (
              <SelectItem key={value} hideIndicator value={value}>
                {m(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/** Project and thread levels saved on this device, with what currently keeps them from alerting. */
export function NotificationOverridesSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const overrides = useClientSettings((settings) => settings.notificationOverrides);
  const globalMode = useClientSettings((settings) => settings.notificationMode);
  const inAppNotificationsEnabled = useClientSettings(
    (settings) => settings.inAppNotificationsEnabled,
  );
  // Permission and audio state have no events; a recovery action re-renders to show the result.
  const [, setRecoveryAttempt] = useState(0);
  // Focus lands here when the focused remove or reset button goes away.
  const listRef = useRef<HTMLDivElement>(null);

  const levels = [...Object.values(overrides.projects), ...Object.values(overrides.threads)];
  const permission = readNotificationPermission();
  const reasons = [
    ...new Set(
      levels.flatMap((level) =>
        blockedNotificationReasons(level, {
          globalMode,
          inAppNotificationsEnabled,
          permission,
          audioReady: isNotificationAudioReady(),
        }),
      ),
    ),
  ];

  const reset = async () => {
    const saved = await settlePromise(() => resetNotificationOverrides());
    if (saved._tag === "Failure") showNotificationSaveFailure();
    else listRef.current?.focus();
  };

  return (
    <SettingsRow
      {...searchableSetting("notification-overrides")}
      description={gt(
        "Levels set from a project or thread menu on this device. A thread's level beats its project's, and Off above silences them all.",
      )}
      control={
        levels.length > 0 ? (
          <Button size="sm" variant="outline" onClick={() => void reset()}>
            {gt("Reset all overrides")}
          </Button>
        ) : null
      }
    >
      <div ref={listRef} tabIndex={-1} className="space-y-2 pt-2 pb-2 outline-none">
        {levels.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {gt("No project or thread has its own level.")}
          </p>
        ) : (
          <NotificationOverrideList overrides={overrides} fallbackFocus={listRef} />
        )}
        {reasons.length > 0 ? (
          <div role="status" className="space-y-1.5 text-xs text-warning-foreground">
            {reasons.map((reason) => (
              <p key={reason}>{blockedNotificationReasonLabel(reason, m)}</p>
            ))}
            <div className="flex gap-2">
              {reasons.includes("permission-needed") ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    void settlePromise(() => Notification.requestPermission()).then(() =>
                      setRecoveryAttempt((attempt) => attempt + 1),
                    )
                  }
                >
                  {gt("Allow notifications")}
                </Button>
              ) : null}
              {reasons.includes("audio-locked") ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    void prepareNotificationAudio().then(() =>
                      setRecoveryAttempt((attempt) => attempt + 1),
                    )
                  }
                >
                  {gt("Allow sound")}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </SettingsRow>
  );
}

// Mounted only while overrides exist, so Settings does not watch every thread shell otherwise.
function NotificationOverrideList({
  overrides,
  fallbackFocus,
}: {
  readonly overrides: NotificationOverrides;
  readonly fallbackFocus: RefObject<HTMLDivElement | null>;
}) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const threads = useThreadShells();
  const environments = useEnvironmentIdentities();
  const listRef = useRef<HTMLUListElement>(null);

  const projectTitles = new Map(
    projects.map((project) => [
      projectKey({ environmentId: project.environmentId, projectId: project.id }),
      project.title,
    ]),
  );
  const threadTitles = new Map(
    threads.map((thread) => [
      threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
      thread.title,
    ]),
  );
  const environmentLabels = new Map(
    environments.map((entry) => [entry.environmentId, entry.label]),
  );
  const rows = notificationOverrideRows(overrides, {
    projectTitle: (environmentId, projectId) =>
      projectTitles.get(projectKey({ environmentId, projectId: ProjectId.make(projectId) })) ??
      null,
    threadTitle: (environmentId, threadId) =>
      threadTitles.get(threadKey({ environmentId, threadId: ThreadId.make(threadId) })) ?? null,
    environmentLabel: (environmentId) => environmentLabels.get(environmentId) ?? null,
  });

  const remove = async (row: NotificationOverrideRow, index: number) => {
    // The row after it, or before it when it was last, takes focus once it is gone.
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? [];
    const neighbor = buttons[index + 1] ?? buttons[index - 1] ?? null;
    const saved = await settlePromise(() => setNotificationOverride(row.kind, [row.key], null));
    if (saved._tag === "Failure") {
      showNotificationSaveFailure();
      return;
    }
    (neighbor?.isConnected ? neighbor : fallbackFocus.current)?.focus();
  };

  return (
    <ul ref={listRef} className="divide-y divide-border rounded-lg border">
      {rows.map((row, index) => {
        const name =
          row.name ?? gt("Unavailable", { $context: "deleted or unknown project or thread" });
        const details = [
          row.kind === "projects"
            ? gt("Project", { $context: "kind of notification override" })
            : gt("Thread", { $context: "kind of notification override" }),
          row.environmentLabel,
        ]
          .filter((part) => part !== null)
          .join(" · ");
        return (
          <li key={`${row.kind}:${row.key}`} className="flex items-center gap-3 px-3 py-1.5">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm">{name}</p>
              <p className="truncate text-xs text-muted-foreground">{details}</p>
            </div>
            <span className="shrink-0 text-xs text-muted-foreground">
              {notificationLevelLabel(row.level, m)}
            </span>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("Remove the level for {name} ({details})", { name, details })}
              onClick={() => void remove(row, index)}
            >
              <XIcon className="size-3" />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

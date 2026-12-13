import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import {
  blockedNotificationReasonLabel,
  blockedNotificationReasons,
  readNotificationPermission,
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
  const projects = useProjects();
  const threads = useThreadShells();
  const environments = useEnvironmentIdentities();
  // Permission and audio state have no events; a recovery action re-renders to show the result.
  const [, setRecoveryAttempt] = useState(0);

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
  const permission = readNotificationPermission();
  const reasons = [
    ...new Set(
      rows.flatMap((row) =>
        blockedNotificationReasons(row.level, {
          globalMode,
          inAppNotificationsEnabled,
          permission,
          audioReady: isNotificationAudioReady(),
        }),
      ),
    ),
  ];

  const remove = (row: NotificationOverrideRow) => {
    void settlePromise(() => setNotificationOverride(row.kind, [row.key], null));
  };

  return (
    <SettingsRow
      {...searchableSetting("notification-overrides")}
      description={gt(
        "Levels set from a project or thread menu on this device. A thread's level beats its project's, and Off above silences them all.",
      )}
      control={
        rows.length > 0 ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void settlePromise(() => resetNotificationOverrides())}
          >
            {gt("Reset all overrides")}
          </Button>
        ) : null
      }
    >
      <div className="space-y-2 pt-2 pb-2">
        {rows.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {gt("No project or thread has its own level.")}
          </p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border">
            {rows.map((row) => {
              const name =
                row.name ?? gt("Unavailable", { $context: "deleted or unknown project or thread" });
              return (
                <li key={`${row.kind}:${row.key}`} className="flex items-center gap-3 px-3 py-1.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm">{name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {[
                        row.kind === "projects"
                          ? gt("Project", { $context: "kind of notification override" })
                          : gt("Thread", { $context: "kind of notification override" }),
                        row.environmentLabel,
                      ]
                        .filter((part) => part !== null)
                        .join(" · ")}
                    </p>
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {notificationLevelLabel(row.level, m)}
                  </span>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt("Remove the level for {name}", { name })}
                    onClick={() => remove(row)}
                  >
                    <XIcon className="size-3" />
                  </Button>
                </li>
              );
            })}
          </ul>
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

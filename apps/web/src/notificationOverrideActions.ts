import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { ProjectId, ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";
import type { ClientSettings, NotificationOverrideMode } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import {
  notificationOverrideChoice,
  type NotificationOverrideMenuState,
} from "./components/notificationOverrideMenu.logic";
import { toastManager } from "./components/ui/toast";
import { getClientSettings } from "./hooks/useSettings";
import { m, type MessageResolver } from "./i18n/messages";
import {
  levelHasDesktopNotifications,
  levelHasSound,
  type NotificationLevel,
  type NotificationOverrideKind,
  resolveNotificationMode,
  setNotificationOverride,
} from "./notificationOverrides";
import { isNotificationAudioReady, prepareNotificationAudio } from "./threadNotifications";

export type BlockedNotificationReason =
  | "global-off"
  | "permission-needed"
  | "permission-denied"
  | "notifications-unsupported"
  | "banners-off"
  | "audio-locked";

export type NotificationPermissionState = NotificationPermission | "unsupported";

/** Why a level the user chose cannot reach them right now, in the order to fix them. */
export function blockedNotificationReasons(
  level: NotificationLevel,
  environment: {
    readonly globalMode: NotificationLevel;
    readonly inAppNotificationsEnabled: boolean;
    readonly permission: NotificationPermissionState;
    readonly audioReady: boolean;
  },
): ReadonlyArray<BlockedNotificationReason> {
  if (level === "mute" || level === "off") return [];
  if (environment.globalMode === "off") return ["global-off"];
  const reasons: BlockedNotificationReason[] = [];
  if (levelHasDesktopNotifications(level)) {
    if (environment.permission === "unsupported") reasons.push("notifications-unsupported");
    else if (environment.permission === "default") reasons.push("permission-needed");
    else if (environment.permission === "denied") reasons.push("permission-denied");
    // Banners are then the only way notifications show, and only while T3 Code has focus.
    if (reasons.length > 0 && !environment.inAppNotificationsEnabled) reasons.push("banners-off");
  }
  if (levelHasSound(level) && !environment.audioReady) reasons.push("audio-locked");
  return reasons;
}

export function blockedNotificationReasonLabel(
  reason: BlockedNotificationReason,
  resolve: MessageResolver = m,
): string {
  switch (reason) {
    case "global-off":
      return resolve(
        msg("Notifications are Off in Settings, which silences every project and thread."),
      );
    case "permission-needed":
      return resolve(msg("System notifications need your permission before they can show."));
    case "permission-denied":
      return resolve(
        msg(
          "System notifications are blocked. Allow them for T3 Code in your browser or system settings.",
        ),
      );
    case "notifications-unsupported":
      return resolve(
        msg("System notifications need a supported browser over HTTPS, or the desktop app."),
      );
    case "banners-off":
      return resolve(
        msg(
          "In-app notifications are off. Turn them on in Settings to see alerts while T3 Code has focus.",
        ),
      );
    case "audio-locked":
      return resolve(
        msg("The browser has not allowed sound yet. Click anywhere in T3 Code, then try again."),
      );
  }
}

export function readNotificationPermission(): NotificationPermissionState {
  return typeof Notification === "undefined" || !window.isSecureContext
    ? "unsupported"
    : Notification.permission;
}

export function showNotificationSaveFailure(): void {
  toastManager.add({
    type: "error",
    title: m(msg("Could not save the notification setting")),
    description: m(msg("An error occurred.")),
  });
}

/**
 * Saves the choice whatever the permission result, then says which of its channels are blocked.
 * Called from the menu selection, so the permission prompt and audio unlock follow a gesture.
 */
async function chooseNotificationOverride(
  kind: NotificationOverrideKind,
  keys: ReadonlyArray<string>,
  level: NotificationOverrideMode | null,
): Promise<void> {
  const audio =
    level !== null && levelHasSound(level) ? prepareNotificationAudio() : Promise.resolve(true);
  // While global Off silences everything, a permission prompt would ask for nothing usable.
  const permission =
    level !== null &&
    levelHasDesktopNotifications(level) &&
    getClientSettings().notificationMode !== "off" &&
    readNotificationPermission() === "default"
      ? settlePromise(() => Notification.requestPermission())
      : null;
  const saved = await settlePromise(() => setNotificationOverride(kind, keys, level));
  if (saved._tag === "Failure") {
    showNotificationSaveFailure();
    return;
  }
  await permission;
  const audioReady = (await audio) || isNotificationAudioReady();
  if (level === null) return;
  const settings = getClientSettings();
  const reasons = blockedNotificationReasons(level, {
    globalMode: settings.notificationMode,
    inAppNotificationsEnabled: settings.inAppNotificationsEnabled,
    permission: readNotificationPermission(),
    audioReady,
  });
  if (reasons.length === 0) return;
  toastManager.add({
    type: "warning",
    title: m(msg("Saved, but some alerts are blocked")),
    description: reasons.map((reason) => blockedNotificationReasonLabel(reason)).join(" "),
  });
}

export function threadNotificationMenuState(
  settings: ClientSettings,
  thread: ScopedThreadRef & { readonly projectId: ProjectId | null },
): NotificationOverrideMenuState {
  return {
    scope: "thread",
    own: settings.notificationOverrides.threads[threadKey(thread)] ?? null,
    effective: resolveNotificationMode(settings, thread),
  };
}

/** A grouped folder sets every member project; it shows one level only when they all agree. */
export function projectNotificationMenuState(
  settings: ClientSettings,
  primary: ScopedProjectRef,
  members: ReadonlyArray<ScopedProjectRef>,
): NotificationOverrideMenuState {
  const levels = new Set(
    [primary, ...members].map(
      (member) => settings.notificationOverrides.projects[projectKey(member)] ?? null,
    ),
  );
  return {
    scope: "project",
    own: levels.size > 1 ? "mixed" : ([...levels][0] ?? null),
    effective: resolveNotificationMode(settings, primary),
  };
}

/** Applies a thread's Notifications submenu choice; false when the item was not one. */
export function applyThreadNotificationChoice(id: string, thread: ScopedThreadRef): boolean {
  const choice = notificationOverrideChoice(id);
  if (choice === undefined) return false;
  void chooseNotificationOverride("threads", [threadKey(thread)], choice);
  return true;
}

export function applyProjectNotificationChoice(
  id: string,
  projects: ReadonlyArray<ScopedProjectRef>,
): boolean {
  const choice = notificationOverrideChoice(id);
  if (choice === undefined) return false;
  void chooseNotificationOverride("projects", projects.map(projectKey), choice);
  return true;
}

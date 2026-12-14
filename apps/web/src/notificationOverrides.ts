import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type {
  ClientSettings,
  NotificationMode,
  NotificationOverrideMode,
  NotificationOverrides,
} from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import { persistClientSettingsUpdate } from "./hooks/useSettings";

export type NotificationLevel = NotificationMode | NotificationOverrideMode;
export type NotificationSource = "thread" | "project" | "global";

export const NOTIFICATION_OVERRIDE_LABELS = {
  mute: msg("Mute", { $context: "notification override, no alerts for this thread or project" }),
  notifications: msg("Notifications only"),
  sound: msg("Sound only"),
  "notifications-and-sound": msg("Notifications with sound"),
} satisfies Record<NotificationOverrideMode, string>;

export interface NotificationScope {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | null;
  readonly projectId?: ProjectId | null;
}

/** What an alert may use. `banner` is before the separate in-app banner opt-in. */
export interface NotificationChannels {
  readonly os: boolean;
  readonly sound: boolean;
  readonly banner: boolean;
}

export interface ResolvedNotificationMode extends NotificationChannels {
  readonly level: NotificationLevel;
  readonly source: NotificationSource;
}

type OverrideSettings = Pick<ClientSettings, "notificationMode" | "notificationOverrides">;

export function levelHasDesktopNotifications(level: NotificationLevel): boolean {
  return level === "notifications" || level === "notifications-and-sound";
}

export function levelHasSound(level: NotificationLevel): boolean {
  return level === "sound" || level === "notifications-and-sound";
}

function explicit(level: NotificationOverrideMode, source: NotificationSource) {
  const os = levelHasDesktopNotifications(level);
  return { level, source, os, sound: levelHasSound(level), banner: os };
}

/**
 * Global Off silences every channel. Otherwise a thread's own level, then its project's, then the
 * global mode decides. An explicit level replaces both channels, even ones the global mode lacks.
 */
export function resolveNotificationMode(
  settings: OverrideSettings,
  scope: NotificationScope,
): ResolvedNotificationMode {
  const global = settings.notificationMode;
  if (global === "off") {
    return { level: "off", source: "global", os: false, sound: false, banner: false };
  }
  const { environmentId, threadId, projectId } = scope;
  const threadLevel =
    threadId == null
      ? undefined
      : settings.notificationOverrides.threads[threadKey({ environmentId, threadId })];
  if (threadLevel !== undefined) return explicit(threadLevel, "thread");
  const projectLevel =
    projectId == null
      ? undefined
      : settings.notificationOverrides.projects[projectKey({ environmentId, projectId })];
  if (projectLevel !== undefined) return explicit(projectLevel, "project");
  return {
    level: global,
    source: "global",
    os: levelHasDesktopNotifications(global),
    sound: levelHasSound(global),
    banner: true,
  };
}

/** Which channels any scope can use now, so listeners exist only while something can alert. */
export function reachableNotificationChannels(
  settings: OverrideSettings,
): Pick<NotificationChannels, "os" | "sound"> {
  if (settings.notificationMode === "off") return { os: false, sound: false };
  const levels: ReadonlyArray<NotificationLevel> = [
    settings.notificationMode,
    ...Object.values(settings.notificationOverrides.threads),
    ...Object.values(settings.notificationOverrides.projects),
  ];
  return {
    os: levels.some(levelHasDesktopNotifications),
    sound: levels.some(levelHasSound),
  };
}

export type NotificationOverrideKind = keyof NotificationOverrides;

/** Sets or clears (`null`, inherit) only the named entries, leaving every other entry as it is. */
function withNotificationOverrides(
  settings: ClientSettings,
  kind: NotificationOverrideKind,
  keys: ReadonlyArray<string>,
  level: NotificationOverrideMode | null,
): ClientSettings {
  const entries = { ...settings.notificationOverrides[kind] };
  let changed = false;
  for (const key of keys) {
    if (level === null) {
      if (!Object.hasOwn(entries, key)) continue;
      delete entries[key];
    } else {
      if (entries[key] === level) continue;
      entries[key] = level;
    }
    changed = true;
  }
  return changed
    ? {
        ...settings,
        notificationOverrides: { ...settings.notificationOverrides, [kind]: entries },
      }
    : settings;
}

// Applied to what storage holds at write time: a whole map from an older snapshot would overwrite
// entries another edit, in this tab or another, saved in between.
export function setNotificationOverride(
  kind: NotificationOverrideKind,
  keys: ReadonlyArray<string>,
  level: NotificationOverrideMode | null,
): Promise<ClientSettings> {
  return persistClientSettingsUpdate(
    (current) => withNotificationOverrides(current, kind, keys, level),
    undefined,
    { fromSaved: true },
  );
}

export function resetNotificationOverrides(): Promise<ClientSettings> {
  return persistClientSettingsUpdate(
    (current) =>
      Object.keys(current.notificationOverrides.projects).length === 0 &&
      Object.keys(current.notificationOverrides.threads).length === 0
        ? current
        : { ...current, notificationOverrides: { projects: {}, threads: {} } },
    undefined,
    { fromSaved: true },
  );
}

export interface NotificationEligibilityHold {
  /** The channels that stayed eligible from the event until now. */
  readonly current: () => NotificationChannels;
  readonly release: () => void;
}

/**
 * Fixes an alert's channels when its event happens. Every settings change narrows each held
 * alert to what its scope still allows, so a channel muted and unmuted before delivery stays off.
 */
export function createNotificationEligibility() {
  const held = new Set<() => void>();
  return {
    hold(resolve: () => NotificationChannels): NotificationEligibilityHold {
      let eligible = resolve();
      const narrow = () => {
        const now = resolve();
        eligible = {
          os: eligible.os && now.os,
          sound: eligible.sound && now.sound,
          banner: eligible.banner && now.banner,
        };
      };
      held.add(narrow);
      return {
        current: () => {
          narrow();
          return eligible;
        },
        release: () => {
          held.delete(narrow);
        },
      };
    },
    /** Call on every client settings change, before anything is delivered. */
    refresh(): void {
      for (const narrow of held) narrow();
    },
  };
}

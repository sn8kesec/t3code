import type { ContextMenuItem } from "@t3tools/contracts";
import type { NotificationOverrideMode } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";
import {
  NOTIFICATION_OVERRIDE_LABELS,
  type NotificationLevel,
  type ResolvedNotificationMode,
} from "../notificationOverrides";
import { NOTIFICATION_MODE_LABELS } from "../threadNotifications";

const LEVELS = ["mute", "notifications", "sound", "notifications-and-sound"] as const;

export type NotificationOverrideMenuId =
  | "notifications"
  | "notifications:effective"
  | "notifications:inherit"
  | `notifications:${NotificationOverrideMode}`;

export interface NotificationOverrideMenuState {
  readonly scope: "thread" | "project";
  /** The scope's own level; `mixed` when a grouped project's members disagree. */
  readonly own: NotificationOverrideMode | null | "mixed";
  readonly effective: ResolvedNotificationMode;
}

export function isNotificationOverrideMenuId(id: string): id is NotificationOverrideMenuId {
  return id === "notifications" || id.startsWith("notifications:");
}

/** The level a chosen item sets: `null` inherits, `undefined` is not a choice. */
export function notificationOverrideChoice(
  id: string,
): NotificationOverrideMode | null | undefined {
  if (id === "notifications:inherit") return null;
  return LEVELS.find((level) => id === `notifications:${level}`);
}

export function notificationLevelLabel(level: NotificationLevel, resolve: MessageResolver = m) {
  return level === "off"
    ? resolve(NOTIFICATION_MODE_LABELS.off)
    : resolve(NOTIFICATION_OVERRIDE_LABELS[level]);
}

function sourceLabel(state: NotificationOverrideMenuState, resolve: MessageResolver): string {
  const { effective, scope } = state;
  if (effective.level === "off") return resolve(msg("Global setting is Off"));
  if (effective.source === "global") return resolve(msg("From global setting"));
  if (effective.source === "project") {
    return scope === "project"
      ? resolve(msg("Set on this project"))
      : resolve(msg("Inherited from project"));
  }
  return resolve(msg("Set on this thread"));
}

export function buildNotificationOverrideMenuItem(
  state: NotificationOverrideMenuState,
  resolve: MessageResolver = m,
): ContextMenuItem<NotificationOverrideMenuId> {
  // Global Off decides every member, so a mixed folder still shows Off.
  const mixed = state.own === "mixed" && state.effective.level !== "off";
  const effectiveLabel = mixed
    ? resolve(msg("Mixed", { $context: "notification levels differ across environments" }))
    : notificationLevelLabel(state.effective.level, resolve);
  return {
    id: "notifications",
    label: resolve(msg("Notifications", { $context: "submenu of notification levels" })),
    icon: state.effective.level === "mute" || state.effective.level === "off" ? "bell-off" : "bell",
    detail: effectiveLabel,
    children: [
      // Native menus drop headers, so the effective level is a disabled row both menus show.
      {
        id: "notifications:effective",
        label: effectiveLabel,
        ...(mixed ? {} : { detail: sourceLabel(state, resolve) }),
        disabled: true,
      },
      {
        id: "notifications:inherit",
        label: resolve(msg("Inherit", { $context: "notification level follows the parent" })),
        checked: state.own === null,
        separatorBefore: true,
      },
      ...LEVELS.map((level) => ({
        id: `notifications:${level}` as const,
        label: resolve(NOTIFICATION_OVERRIDE_LABELS[level]),
        checked: state.own === level,
      })),
    ],
  };
}

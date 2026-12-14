import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { dismissContextMenu, showContextMenuFallback } from "../contextMenuFallback";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
} from "../hooks/useSettings";
import {
  applyThreadNotificationChoice,
  threadNotificationMenuState,
} from "../notificationOverrideActions";
import { buildThreadActionMenuItems } from "./threadActionMenu.logic";

const thread = {
  environmentId: EnvironmentId.make("laptop"),
  threadId: ThreadId.make("login"),
  projectId: ProjectId.make("app"),
};

function press(key: string) {
  document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
  );
}

it("reaches the thread's Notifications submenu by keyboard and saves the chosen level", async () => {
  __resetClientSettingsPersistenceForTests();
  // Override edits apply to what storage holds, so it starts empty like the snapshot below.
  localStorage.clear();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    notificationMode: "notifications",
    notificationOverrides: { projects: { "laptop\u0000app": "sound" }, threads: {} },
  });
  using _menu = { [Symbol.dispose]: () => dismissContextMenu() };
  const items = buildThreadActionMenuItems({
    canOperate: false,
    branch: null,
    projectFilter: null,
    isPinned: false,
    isSettled: false,
    autoSettleEnabled: true,
    isSnoozed: false,
    canSnoozeNow: false,
    isRegeneratingTitle: false,
    isRunning: false,
    hasCompletedRun: false,
    supports: {
      settlement: false,
      autoSettleOptOut: false,
      snooze: false,
      pinning: false,
      titleRegeneration: false,
    },
    snoozePresets: [],
    notifications: threadNotificationMenuState(getClientSettings(), thread),
  });
  const chosen = showContextMenuFallback(items);

  // A read-only connection still sets this device's level.
  const submenu = page.getByRole("menuitem", { name: "Notifications, Sound only" });
  await expect.element(submenu).toBeEnabled();
  submenu.element().focus();
  press("ArrowRight");
  await expect
    .element(page.getByRole("menuitem", { name: "Sound only, Inherited from project" }))
    .toBeDisabled();
  await expect.element(page.getByRole("menuitemradio", { name: "Inherit" })).toHaveFocus();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Inherit" }))
    .toHaveAttribute("aria-checked", "true");
  press("ArrowDown");
  await expect.element(page.getByRole("menuitemradio", { name: "Mute" })).toHaveFocus();
  press("Enter");

  const id = await chosen;
  expect(id).toBe("notifications:mute");
  expect(applyThreadNotificationChoice(id!, thread)).toBe(true);
  await vi.waitFor(() =>
    expect(getClientSettings().notificationOverrides).toEqual({
      projects: { "laptop\u0000app": "sound" },
      threads: { "laptop\u0000login": "mute" },
    }),
  );
});

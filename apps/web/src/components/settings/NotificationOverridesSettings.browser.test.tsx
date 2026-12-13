import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
} from "../../hooks/useSettings";
import { NotificationOverridesSettings } from "./NotificationSettings";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  // The same project id on two environments, one renamed since its level was set.
  useProjects: (() => [
    { environmentId: laptop, id: ProjectId.make("app"), title: "Renamed app" },
    { environmentId: server, id: ProjectId.make("app"), title: "App" },
  ]) as never,
  useThreadShells: (() => [
    { environmentId: laptop, id: ThreadId.make("login"), title: "Fix login" },
  ]) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIdentities: (() => [
    { environmentId: laptop, label: "Laptop" },
    { environmentId: server, label: "Server" },
  ]) as never,
}));

function setup(permission: NotificationPermission) {
  __resetClientSettingsPersistenceForTests();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    notificationMode: "notifications",
    inAppNotificationsEnabled: false,
    notificationOverrides: {
      projects: { "laptop\u0000app": "mute", "server\u0000app": "sound" },
      threads: { "laptop\u0000login": "notifications", "laptop\u0000deleted": "sound" },
    },
  });
  return stubGlobal("Notification", { permission, requestPermission: vi.fn() });
}

it("lists each override by environment, keeps unresolved ones, and removes or resets them", async () => {
  using _notification = setup("granted");
  await using _screen = await render(<NotificationOverridesSettings />);

  const list = page.getByRole("list");
  // Resolved names sort first; the deleted thread's entry stays, listed last as Unavailable.
  await expect
    .element(list)
    .toHaveTextContent(
      [
        "AppProject · ServerSound only",
        "Renamed appProject · LaptopMute",
        "Fix loginThread · LaptopNotifications only",
        "UnavailableThread · LaptopSound only",
      ].join(""),
    );

  await page.getByRole("button", { name: "Remove the level for Unavailable" }).click();
  await expect.element(list).not.toHaveTextContent("Unavailable");
  expect(getClientSettings().notificationOverrides.threads).toEqual({
    "laptop\u0000login": "notifications",
  });

  await page.getByRole("button", { name: "Reset all overrides" }).click();
  await expect.element(page.getByText("No project or thread has its own level.")).toBeVisible();
  expect(getClientSettings().notificationOverrides).toEqual({ projects: {}, threads: {} });
});

it("shows denied permission, banners off and locked audio with a way to recover", async () => {
  using _notification = setup("denied");
  await using _screen = await render(<NotificationOverridesSettings />);
  const status = page.getByRole("status");
  for (const reason of [
    "System notifications are blocked. Allow them for T3 Code in your browser or system settings.",
    "In-app notifications are off. Turn them on in Settings to see alerts while T3 Code has focus.",
    "The browser has not allowed sound yet. Click anywhere in T3 Code, then try again.",
  ]) {
    await expect.element(status.getByText(reason)).toBeVisible();
  }
  await expect.element(page.getByRole("button", { name: "Allow sound" })).toBeVisible();
  // A denied prompt cannot be shown again, so recovery is in the browser or system settings.
  await expect
    .element(page.getByRole("button", { name: "Allow notifications" }))
    .not.toBeInTheDocument();
});

import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const persistence = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ persistence }),
}));

import { __resetClientSettingsPersistenceForTests, getClientSettings } from "./hooks/useSettings";
import { blockedNotificationReasons } from "./notificationOverrideActions";
import { resetNotificationOverrides, setNotificationOverride } from "./notificationOverrides";

beforeEach(() => {
  persistence.getClientSettings.mockReset().mockResolvedValue(null);
  persistence.setClientSettings.mockReset().mockResolvedValue(undefined);
  __resetClientSettingsPersistenceForTests();
});

it("keeps every entry across successive edits to different scopes made before hydration", async () => {
  let finishRead!: (settings: ClientSettings) => void;
  persistence.getClientSettings.mockReturnValueOnce(
    new Promise((resolve) => {
      finishRead = resolve;
    }),
  );
  const edits = Promise.all([
    setNotificationOverride("threads", ["one\u0000thread"], "mute"),
    setNotificationOverride("projects", ["one\u0000project", "two\u0000project"], "sound"),
    setNotificationOverride("threads", ["two\u0000thread"], "notifications"),
    setNotificationOverride("threads", ["one\u0000saved"], null),
  ]);
  // Saved entries, including one whose thread this client cannot resolve, load after the edits queue.
  finishRead({
    ...DEFAULT_CLIENT_SETTINGS,
    notificationOverrides: {
      projects: { "gone\u0000project": "mute" },
      threads: { "one\u0000saved": "sound", "gone\u0000thread": "notifications-and-sound" },
    },
  });
  await edits;

  const expected = {
    projects: {
      "gone\u0000project": "mute",
      "one\u0000project": "sound",
      "two\u0000project": "sound",
    },
    threads: {
      "gone\u0000thread": "notifications-and-sound",
      "one\u0000thread": "mute",
      "two\u0000thread": "notifications",
    },
  };
  expect(getClientSettings().notificationOverrides).toEqual(expected);
  expect(persistence.setClientSettings.mock.lastCall?.[0].notificationOverrides).toEqual(expected);

  await resetNotificationOverrides();
  expect(getClientSettings().notificationOverrides).toEqual({ projects: {}, threads: {} });
  expect(persistence.setClientSettings.mock.lastCall?.[0].notificationOverrides).toEqual({
    projects: {},
    threads: {},
  });
});

it.each([
  {
    level: "mute",
    globalMode: "notifications",
    permission: "denied",
    audioReady: false,
    reasons: [],
  },
  {
    level: "notifications-and-sound",
    globalMode: "off",
    permission: "denied",
    audioReady: false,
    reasons: ["global-off"],
  },
  {
    level: "notifications",
    globalMode: "sound",
    permission: "default",
    audioReady: true,
    reasons: ["permission-needed", "banners-off"],
  },
  {
    level: "notifications-and-sound",
    globalMode: "sound",
    permission: "denied",
    audioReady: false,
    reasons: ["permission-denied", "banners-off", "audio-locked"],
  },
  {
    level: "notifications",
    globalMode: "sound",
    permission: "unsupported",
    audioReady: false,
    reasons: ["notifications-unsupported", "banners-off"],
  },
  // With permission, banners are an extra while focused, not the only route.
  {
    level: "notifications",
    globalMode: "sound",
    permission: "granted",
    audioReady: false,
    reasons: [],
  },
] as const)(
  "a $level choice under $globalMode with $permission permission is blocked by $reasons",
  ({ level, globalMode, permission, audioReady, reasons }) => {
    expect(
      blockedNotificationReasons(level, {
        globalMode,
        inAppNotificationsEnabled: false,
        permission,
        audioReady,
      }),
    ).toEqual(reasons);
  },
);

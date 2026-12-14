import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const persistence = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ persistence }),
}));

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

import { buildNotificationOverrideMenuItem } from "./components/notificationOverrideMenu.logic";
import { toastManager } from "./components/ui/toast";
import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
  getClientSettings,
  persistClientSettingsPatch,
} from "./hooks/useSettings";
import {
  applyThreadNotificationChoice,
  blockedNotificationReasons,
  projectNotificationMenuState,
} from "./notificationOverrideActions";
import { resetNotificationOverrides, setNotificationOverride } from "./notificationOverrides";

beforeEach(() => {
  persistence.getClientSettings.mockReset().mockResolvedValue(null);
  persistence.setClientSettings.mockReset().mockResolvedValue(undefined);
  __resetClientSettingsPersistenceForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Storage shared by this tab and a simulated other tab that writes without notifying this one.
function sharedStorage(initial: ClientSettings) {
  let stored = initial;
  persistence.getClientSettings.mockImplementation(async () => stored);
  persistence.setClientSettings.mockImplementation(async (settings) => {
    stored = settings;
  });
  return {
    read: () => stored,
    write: (settings: ClientSettings) => {
      stored = settings;
    },
    writeFromOtherTab: (update: (settings: ClientSettings) => ClientSettings) => {
      stored = update(stored);
    },
  };
}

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

it("keeps another tab's saved entries when this tab edits a different one", async () => {
  const storage = sharedStorage(DEFAULT_CLIENT_SETTINGS);
  await setNotificationOverride("threads", ["this\u0000thread"], "sound");
  storage.writeFromOtherTab((settings) => ({
    ...settings,
    notificationOverrides: {
      ...settings.notificationOverrides,
      threads: { ...settings.notificationOverrides.threads, "other\u0000thread": "mute" },
    },
  }));
  await setNotificationOverride("projects", ["this\u0000project"], "notifications");

  const expected = {
    projects: { "this\u0000project": "notifications" },
    threads: { "this\u0000thread": "sound", "other\u0000thread": "mute" },
  };
  expect(storage.read().notificationOverrides).toEqual(expected);
  expect(getClientSettings().notificationOverrides).toEqual(expected);

  // Choosing the level an entry already has writes nothing.
  const writes = persistence.setClientSettings.mock.calls.length;
  await setNotificationOverride("threads", ["other\u0000thread"], "mute");
  expect(persistence.setClientSettings).toHaveBeenCalledTimes(writes);
});

async function chooseFromMenu(notificationMode: ClientSettings["notificationMode"]) {
  sharedStorage({ ...DEFAULT_CLIENT_SETTINGS, notificationMode });
  // The app hydrates at startup; the menu reads the global mode synchronously.
  await ensureClientSettingsHydrated();
  const notification = {
    permission: "default" as NotificationPermission,
    requestPermission: vi.fn(async () => {
      notification.permission = "denied";
      return "denied" as const;
    }),
  };
  vi.stubGlobal("Notification", notification);
  vi.stubGlobal("window", {
    isSecureContext: true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  const warned = new Promise<unknown>((resolve) => {
    vi.spyOn(toastManager, "add").mockImplementation((toast) => {
      resolve(toast);
      return "toast";
    });
  });
  const thread = {
    environmentId: EnvironmentId.make("laptop"),
    threadId: ThreadId.make("login"),
  };
  expect(applyThreadNotificationChoice("notifications:notifications", thread)).toBe(true);
  return { notification, warned };
}

it("saves the level when the permission prompt is denied, and says notifications are blocked", async () => {
  const { notification, warned } = await chooseFromMenu("sound");
  expect(await warned).toMatchObject({
    type: "warning",
    description: expect.stringContaining("System notifications are blocked."),
  });
  expect(notification.requestPermission).toHaveBeenCalledOnce();
  expect(getClientSettings().notificationOverrides.threads).toEqual({
    "laptop\u0000login": "notifications",
  });
  expect(persistence.setClientSettings.mock.lastCall?.[0].notificationOverrides.threads).toEqual({
    "laptop\u0000login": "notifications",
  });
});

it("does not ask for permission while the global setting is Off", async () => {
  const { notification, warned } = await chooseFromMenu("off");
  expect(await warned).toMatchObject({
    type: "warning",
    description: expect.stringContaining("Notifications are Off in Settings"),
  });
  expect(notification.requestPermission).not.toHaveBeenCalled();
  expect(getClientSettings().notificationOverrides.threads).toEqual({
    "laptop\u0000login": "notifications",
  });
});

it("a grouped project with mixed levels shows Off while the global setting is Off", () => {
  const environmentId = EnvironmentId.make("laptop");
  const members = [
    { environmentId, projectId: ProjectId.make("one") },
    { environmentId, projectId: ProjectId.make("two") },
  ];
  const overrides = {
    projects: { "laptop\u0000one": "mute", "laptop\u0000two": "sound" },
    threads: {},
  } as const;
  const menu = (notificationMode: ClientSettings["notificationMode"]) =>
    buildNotificationOverrideMenuItem(
      projectNotificationMenuState(
        { ...DEFAULT_CLIENT_SETTINGS, notificationMode, notificationOverrides: overrides },
        members[0]!,
        members,
      ),
    );
  expect(menu("notifications").detail).toBe("Mixed");
  expect(menu("off").detail).toBe("Off");
  expect(menu("off").children?.[0]).toMatchObject({
    label: "Off",
    detail: "Global setting is Off",
  });
});

it("keeps an override in the snapshot and storage when a patch lands while it is written", async () => {
  const storage = sharedStorage(DEFAULT_CLIENT_SETTINGS);
  await ensureClientSettingsHydrated();
  let patched: Promise<void> | undefined;
  persistence.setClientSettings.mockImplementationOnce(async (settings) => {
    storage.write(settings);
    patched = persistClientSettingsPatch({ wordWrap: !DEFAULT_CLIENT_SETTINGS.wordWrap });
  });
  await setNotificationOverride("threads", ["this\u0000thread"], "mute");
  await patched;

  for (const settings of [getClientSettings(), storage.read()]) {
    expect(settings.notificationOverrides.threads).toEqual({ "this\u0000thread": "mute" });
    expect(settings.wordWrap).toBe(!DEFAULT_CLIENT_SETTINGS.wordWrap);
  }
});

it.each([
  { locks: false, survivors: 1 },
  { locks: true, survivors: 2 },
])(
  "two tabs editing at once keep $survivors of their overrides when locks are $locks",
  async ({ locks, survivors }) => {
    let stored: ClientSettings = DEFAULT_CLIENT_SETTINGS;
    // A write waits until both tabs have read, or until the other tab is waiting on the lock.
    const bothRead = Promise.withResolvers<void>();
    const otherWaiting = Promise.withResolvers<void>();
    let reads: number | null = null;
    persistence.getClientSettings.mockImplementation(async () => {
      if (reads !== null && ++reads === 2) bothRead.resolve();
      return stored;
    });
    persistence.setClientSettings.mockImplementation(async (settings) => {
      await Promise.race([bothRead.promise, otherWaiting.promise]);
      stored = settings;
    });
    let held = Promise.resolve();
    const lockManager = {
      request: vi.fn(async (_name: string, work: () => Promise<unknown>) => {
        if (lockManager.request.mock.calls.length === 2) otherWaiting.resolve();
        const result = held.then(work);
        held = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      }),
    };
    vi.stubGlobal("navigator", locks ? { locks: lockManager } : {});
    vi.resetModules();
    const otherTab = await import("./notificationOverrides");
    await (await import("./hooks/useSettings")).ensureClientSettingsHydrated();
    await ensureClientSettingsHydrated();
    reads = 0;

    await Promise.all([
      setNotificationOverride("threads", ["this\u0000thread"], "mute"),
      otherTab.setNotificationOverride("threads", ["other\u0000thread"], "sound"),
    ]);
    expect(Object.keys(stored.notificationOverrides.threads)).toHaveLength(survivors);
    expect(lockManager.request).toHaveBeenCalledTimes(locks ? 2 : 0);
  },
);

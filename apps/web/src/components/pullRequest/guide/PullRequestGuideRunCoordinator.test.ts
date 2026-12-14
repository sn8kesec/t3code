import type { AnyRouter } from "@tanstack/react-router";
import {
  EnvironmentId,
  ProjectId,
  type PullRequestRef,
  type PullRequestReviewGuideResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { guideRunKey, useGuideRunStore } from "./guideRunStore";
import { startGuideRunNotifications } from "./PullRequestGuideRunCoordinator";

const guides = vi.hoisted(() => ({
  family: null as unknown as (key: string) => unknown,
  settings: {
    notificationMode: "off",
    inAppNotificationsEnabled: false,
    notificationOverrides: { projects: {}, threads: {} },
  } as {
    notificationMode: string;
    inAppNotificationsEnabled: boolean;
    notificationOverrides: { projects: Record<string, string>; threads: Record<string, string> };
  },
  settingsListeners: new Set<() => void>(),
  settingsReads: 0,
  sound: vi.fn(),
  toast: vi.fn(),
  closeToast: vi.fn(),
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  getClientSettings: (() => {
    guides.settingsReads += 1;
    return guides.settings;
  }) as never,
  subscribeClientSettings: ((listener: () => void) => {
    guides.settingsListeners.add(listener);
    return () => guides.settingsListeners.delete(listener);
  }) as never,
}));
vi.mock(import("~/threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: guides.sound,
}));
vi.mock(import("../../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: { ...actual.toastManager, add: guides.toast, close: guides.closeToast } as never,
  };
});
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      reviewGuide: ((target: { environmentId: string; input: PullRequestRef }) =>
        guides.family(`${target.environmentId}:${target.input.number}`)) as never,
    },
  };
});

const guideAtom = Atom.family((_key: string) =>
  Atom.make<AsyncResult.AsyncResult<PullRequestReviewGuideResult, never>>(AsyncResult.initial()),
);
guides.family = guideAtom;

const environmentId = EnvironmentId.make("env-1");
function reference(number: number): PullRequestRef {
  return { projectId: ProjectId.make("project-1"), repository: "acme/app", number };
}
const running = {
  guide: null,
  run: { _tag: "Running" },
} as unknown as PullRequestReviewGuideResult;
const idle = { guide: null, run: null } as unknown as PullRequestReviewGuideResult;

function setup() {
  useGuideRunStore.setState({ watches: {} });
  guides.settings = {
    notificationMode: "off",
    inAppNotificationsEnabled: false,
    notificationOverrides: { projects: {}, threads: {} },
  };
  guides.settingsListeners.clear();
  guides.sound.mockReset();
  guides.toast.mockClear();
  guides.closeToast.mockReset();
  const registry = AtomRegistry.make();
  const refresh = vi.spyOn(registry, "refresh");
  const refreshed = () =>
    refresh.mock.calls.flatMap(([atom]) =>
      [1, 2].filter((number) => atom === guideAtom(`${environmentId}:${number}`)).map(String),
    );
  const stop = startGuideRunNotifications(registry, { navigate: vi.fn() } as unknown as AnyRouter);
  const watch = (number: number, since = 0) =>
    useGuideRunStore.getState().watch({
      environmentId,
      reference: reference(number),
      title: null,
      previousGuideAt: null,
      previousFailedAt: null,
      since,
    });
  return { registry, refreshed, stop, watch };
}

it("polls each watched run once, however often the watches change", () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  const { registry, refreshed, stop, watch } = setup();
  registry.set(guideAtom(`${environmentId}:1`), AsyncResult.success(running));
  registry.set(guideAtom(`${environmentId}:2`), AsyncResult.success(running));
  watch(1);
  watch(2);
  vi.advanceTimersByTime(5_000);
  expect(refreshed().toSorted()).toEqual(["1", "2"]);
  stop();
});

it("does not keep polling a run that settles on its first read", () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  const { registry, refreshed, stop, watch } = setup();
  // Long unseen and not running: the first read retires the watch.
  registry.set(guideAtom(`${environmentId}:1`), AsyncResult.success(idle));
  watch(1, 0);
  expect(useGuideRunStore.getState().watches[guideRunKey(environmentId, reference(1))]).toBe(
    undefined,
  );
  vi.advanceTimersByTime(5_000);
  expect(refreshed()).toEqual([]);
  stop();
});

it("does not report the previous run's failure when a Running answer starts a watch", () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  const { registry, stop } = setup();
  const atom = guideAtom(`${environmentId}:1`);
  const key = guideRunKey(environmentId, reference(1));
  registry.set(
    atom,
    AsyncResult.success({
      guide: null,
      run: { _tag: "Failed", failedAt: "2026-10-01T00:00:00.000Z", detail: "old failure" },
    } as unknown as PullRequestReviewGuideResult),
  );
  // What the reviewGuide answer handler does before the Running answer replaces the atom's value.
  useGuideRunStore.getState().watch({
    environmentId,
    reference: reference(1),
    title: null,
    previousGuideAt: null,
    previousFailedAt: null,
    since: 0,
    answeredRunning: true,
  });
  expect(useGuideRunStore.getState().watches[key]).toBeDefined();
  registry.set(atom, AsyncResult.success(running));
  expect(useGuideRunStore.getState().watches[key]).toBeDefined();
  registry.set(atom, AsyncResult.success(idle));
  expect(useGuideRunStore.getState().watches[key]).toBe(undefined);
  stop();
});

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  constructor(readonly title: string) {
    super();
    TestNotification.sent.push(this);
  }
}

describe("guide alerts follow the project's notification level", () => {
  const ready = {
    guide: { generatedAt: "2026-12-13T00:00:00.000Z" },
    run: null,
  } as unknown as PullRequestReviewGuideResult;
  const projectEntry = `${environmentId}\u0000project-1`;

  function settleGuide(input: {
    readonly mode: string;
    readonly project?: string;
    readonly looking?: boolean;
    readonly shown?: boolean;
  }) {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers();
    const app = setup();
    TestNotification.sent = [];
    guides.settings = {
      ...guides.settings,
      notificationMode: input.mode,
      notificationOverrides: {
        projects: input.project === undefined ? {} : { [projectEntry]: input.project },
        threads: {},
      },
    };
    const atom = guideAtom(`${environmentId}:1`);
    app.registry.set(atom, AsyncResult.success(running));
    app.watch(1);
    // Unit tests have no DOM: the coordinator reads focus and whether the guide is on screen.
    vi.stubGlobal("Notification", TestNotification);
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    vi.stubGlobal("document", {
      visibilityState: "visible",
      hasFocus: () => input.looking === true,
      querySelector: () => (input.shown === true ? {} : null),
    });
    using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
    app.registry.set(atom, AsyncResult.success(ready));
    return {
      ...app,
      changeSettings: (change: Partial<typeof guides.settings>) => {
        guides.settingsReads = 0;
        guides.settings = { ...guides.settings, ...change };
        for (const listener of guides.settingsListeners) listener();
      },
    };
  }

  it.each([
    { project: undefined, mode: "notifications", sent: 1, sound: 0 },
    { project: "mute", mode: "notifications", sent: 0, sound: 0 },
    { project: "sound", mode: "notifications", sent: 0, sound: 1 },
    { project: "notifications-and-sound", mode: "sound", sent: 1, sound: 1 },
    { project: undefined, mode: "off", sent: 0, sound: 0 },
    { project: "notifications-and-sound", mode: "off", sent: 0, sound: 0 },
  ])(
    "project $project under global $mode sends $sent notifications and $sound sounds",
    ({ project, mode, sent, sound }) => {
      // The project is never loaded here: a saved override applies by id alone.
      const app = settleGuide(project === undefined ? { mode } : { mode, project });
      expect(TestNotification.sent.map(({ title }) => title)).toEqual(
        sent === 1 ? ["Review guide ready"] : [],
      );
      expect(guides.sound).toHaveBeenCalledTimes(sound);
      app.stop();
    },
  );

  it("global Off also silences the in-app banner while looking", () => {
    const app = settleGuide({ mode: "off", looking: true });
    expect(guides.toast).not.toHaveBeenCalled();
    app.stop();
  });

  it("closes the project's open notification and banner when the project is muted", () => {
    const shown = settleGuide({ mode: "notifications" });
    shown.changeSettings({
      notificationOverrides: { projects: { [projectEntry]: "mute" }, threads: {} },
    });
    expect(TestNotification.sent[0]?.close).toHaveBeenCalled();
    shown.stop();

    guides.toast.mockReturnValueOnce("guide-toast");
    const banner = settleGuide({ mode: "notifications", looking: true });
    expect(guides.toast).toHaveBeenCalledTimes(1);
    banner.changeSettings({ notificationMode: "off" });
    expect(guides.closeToast).toHaveBeenCalledWith("guide-toast");
    banner.stop();
  });

  it("takes no hold for a guide already on screen, so later settings changes resolve nothing", () => {
    const app = settleGuide({ mode: "notifications-and-sound", looking: true, shown: true });
    expect(guides.sound).not.toHaveBeenCalled();
    expect(guides.toast).not.toHaveBeenCalled();
    app.changeSettings({ notificationMode: "sound" });
    // Only the coordinator's own listener reads settings; no leaked hold re-resolves.
    expect(guides.settingsReads).toBe(1);
    app.stop();
  });
});

import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { threadNotificationTag } from "../threadNotifications";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  scope: "all",
  overrides: { projects: {}, threads: {} } as {
    projects: Record<string, string>;
    threads: Record<string, string>;
  },
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      chiefInboxStatus: ((target: { environmentId: string }) =>
        chiefAtom(target.environmentId)) as never,
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
    completionAlertScope: state.scope,
    notificationOverrides: state.overrides,
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const chiefAtom = Atom.family((_id: string) =>
  Atom.make<AsyncResult.AsyncResult<unknown, unknown>>(AsyncResult.initial()),
);
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  projectId: "project",
  lastErrorClass: null as string | null,
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: input.projectId,
    lastErrorClass: input.lastErrorClass,
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.scope = "all";
  state.overrides = { projects: {}, threads: {} };
  state.settingsListeners.clear();
  registry.set(environmentIdsAtom, ["one", "two"]);
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies once per %s request, not again as queued runs start behind it",
  async (flag) => {
    await using app = setup();
    app.start();
    const waiting = (turnId: string, pendingRequestId: string) =>
      shell({
        [flag]: true,
        pendingRequestId,
        latestTurn: { turnId, state: "running", completedAt: null },
      });
    state.shells.set("one", waiting("turn-1", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-2"));
    const title = flag === "hasPendingApprovals" ? "Approval needed" : "Input needed";
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([title, title]);
  },
);

it("presents completion notifications and sound as soon as the shell completes", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  expect(TestNotification.sent.map((sent) => sent.title)).toEqual(["Thread completed"]);
  expect(state.sound).toHaveBeenCalledWith("completion", expect.any(Function));
});

it.each([
  { client: "desktop app", when: "at startup", bridge: {}, beforeGesture: 1 },
  { client: "browser", when: "on the first gesture", bridge: undefined, beforeGesture: 0 },
])("readies notification sound in the $client $when", async ({ bridge, beforeGesture }) => {
  await using app = setup();
  using _bridge = stubGlobal("desktopBridge", bridge);
  state.mode = "sound";
  app.start();
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture);
  document.dispatchEvent(new Event("pointerdown"));
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture + 1);
});

it.each([false, true])(
  "presents one completion when a monitor ends with a final wake (disconnected: %s)",
  async (disconnect) => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications-and-sound";
    app.start();
    const watching = (
      turnId: string,
      turnState: string,
      completedAt: string | null,
      latestRunBackgroundWake: boolean,
      pendingBackgroundTasks: ReadonlyArray<{ taskId: string; kind: "monitor" }>,
    ) => ({
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...toV2ThreadShell({
              ...thread,
              latestTurn: { turnId, state: turnState, completedAt },
            }),
            latestRunBackgroundWake,
            pendingBackgroundTasks,
          },
        ],
      }),
    });
    const monitor = [{ taskId: "watch", kind: "monitor" as const }];
    const titles = () => TestNotification.sent.map(({ title }) => title);
    state.shells.set(
      "one",
      watching("turn", "completed", "2026-09-13T07:00:01.000Z", false, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    state.shells.set("one", watching("wake", "running", null, true, monitor));
    state.shells.set(
      "one",
      watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    // The adapter drains the roster before the final wake starts.
    state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
    expect(titles()).toEqual(["Thread completed"]);
    if (disconnect) {
      state.shells.set("one", {
        ...watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []),
        status: "cached",
      });
      vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
      expect(titles()).toEqual(["Thread completed"]);
    }

    state.shells.set("one", watching("final", "running", null, false, []));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
    expect(titles()).toEqual(["Thread completed", "Thread completed"]);
    expect(state.sound).toHaveBeenCalledTimes(2);
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies for offline completion and %s once across reconnects",
  async (flag) => {
    await using app = setup();
    const asking = { id: "asking", hasPendingApprovals: true };
    const offline = { id: "offline", [flag]: true };
    const done = {
      id: "done",
      latestTurn: {
        turnId: "done-turn",
        state: "completed",
        completedAt: "2026-09-13T07:00:00.000Z",
      },
    };
    state.shells.set("one", shell({ id: "working" }, { id: "asking" }, { id: "offline" }, done));
    app.start();
    state.shells.set("one", shell({ id: "working" }, asking, { id: "offline" }, done));
    state.shells.set("one", {
      ...shell({ id: "working" }, asking, { id: "offline" }, done),
      status: "cached",
    });

    const completed = {
      id: "working",
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    };
    state.shells.set("one", {
      ...shell(completed, asking, offline, done),
      status: "synchronizing",
    });
    state.shells.set("one", shell(completed, asking, offline, done));

    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
    state.shells.set("one", { ...shell(completed, asking, offline, done), status: "cached" });
    state.shells.set("one", shell(completed, asking, offline, done));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
  },
);

it.each([false, true])(
  "does not replay a notified completion after reconnect (continued: %s)",
  async (continued) => {
    await using app = setup();
    app.start();
    const completed = shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    });
    state.shells.set("one", completed);
    state.shells.set("one", { ...completed, status: "cached" });
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
    state.shells.set("one", continued ? shell() : completed);
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
  },
);

it("opening a thread or removing its environment closes only its in-app toasts, and disabling notifications closes the rest", async () => {
  await using app = setup();
  state.inApp = true;
  focused = true;
  state.toast
    .mockReturnValueOnce("one-completed")
    .mockReturnValueOnce("one-approval")
    .mockReturnValueOnce("one-other")
    .mockReturnValueOnce("two-completed");
  state.shells.set("one", shell({}, { id: "other" }));
  app.start();
  const completed = {
    latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:01:00Z" },
  };
  state.shells.set("one", shell(completed, { id: "other" }));
  state.shells.set("one", shell({ ...completed, hasPendingApprovals: true }, { id: "other" }));
  state.shells.set(
    "one",
    shell({ ...completed, hasPendingApprovals: true }, { ...completed, id: "other" }),
  );
  state.shells.set("two", shell(completed));
  expect(state.toast).toHaveBeenCalledTimes(4);

  app.openThread("one", "thread");
  expect(state.closeToast.mock.calls).toEqual([["one-completed"], ["one-approval"]]);

  app.setEnvironmentIds(["one"]);
  expect(state.closeToast.mock.calls.slice(2)).toEqual([["two-completed"]]);

  state.mode = "off";
  state.inApp = false;
  app.changeSettings();
  expect(state.closeToast.mock.calls.slice(3)).toEqual([["one-other"]]);
});

const completedAt = (second: number) => ({
  latestTurn: {
    turnId: `turn-${second}`,
    state: "completed",
    completedAt: `2026-09-13T07:00:${String(second).padStart(2, "0")}.000Z`,
  },
});
const EVENTS = {
  completion: completedAt(1),
  failure: { latestTurn: { turnId: "turn", state: "error", completedAt: null } },
  "usage limit": {
    lastErrorClass: "usage_limit",
    latestTurn: { turnId: "turn", state: "error", completedAt: null },
  },
  input: { hasPendingUserInput: true },
  approval: { hasPendingApprovals: true },
} satisfies Record<string, Partial<typeof thread>>;
const TITLES = {
  completion: "Thread completed",
  failure: "Thread failed",
  "usage limit": "Usage limit reached",
  input: "Input needed",
  approval: "Approval needed",
};
const threadEntry = (environmentId = "one", threadId = "thread") =>
  `${environmentId}\u0000${threadId}`;
const projectEntry = (environmentId = "one", projectId = "project") =>
  `${environmentId}\u0000${projectId}`;
const sentTitles = () => TestNotification.sent.map(({ title }) => title);

describe("notification overrides", () => {
  it.each([
    { scope: "thread", level: "mute", os: false, sound: false },
    { scope: "thread", level: "notifications", os: true, sound: false },
    { scope: "thread", level: "sound", os: false, sound: true },
    { scope: "thread", level: "notifications-and-sound", os: true, sound: true },
    { scope: "project", level: "mute", os: false, sound: false },
    { scope: "project", level: "notifications", os: true, sound: false },
    { scope: "project", level: "sound", os: false, sound: true },
    { scope: "project", level: "notifications-and-sound", os: true, sound: true },
  ])(
    "a $scope set to $level replaces both channels of the global mode, and global Off silences it",
    async ({ scope, level, os, sound }) => {
      await using app = setup();
      state.mode = "notifications";
      state.overrides =
        scope === "thread"
          ? { projects: {}, threads: { [threadEntry()]: level } }
          : { projects: { [projectEntry()]: level }, threads: {} };
      app.start();
      state.shells.set("one", shell(EVENTS.approval));
      expect(sentTitles()).toEqual(os ? ["Approval needed"] : []);
      expect(state.sound).toHaveBeenCalledTimes(sound ? 1 : 0);

      state.mode = "off";
      app.changeSettings();
      state.shells.set("one", shell({ ...EVENTS.approval, pendingRequestId: "request-2" }));
      expect(sentTitles()).toEqual(os ? ["Approval needed"] : []);
      expect(state.sound).toHaveBeenCalledTimes(sound ? 1 : 0);
    },
  );

  it.each(Object.keys(EVENTS) as Array<keyof typeof EVENTS>)(
    "routes a %s from the thread: its own level unmutes a muted project",
    async (event) => {
      await using app = setup();
      state.mode = "sound";
      state.overrides = {
        projects: { [projectEntry()]: "mute" },
        threads: { [threadEntry("one", "loud")]: "notifications" },
      };
      app.start();
      state.shells.set("one", shell({}, { id: "loud" }));
      state.shells.set("one", shell(EVENTS[event], { ...EVENTS[event], id: "loud" }));
      expect(sentTitles()).toEqual([TITLES[event]]);
      expect(TestNotification.sent[0]?.options.tag).toBe(
        threadNotificationTag(EnvironmentId.make("one"), ThreadId.make("loud")),
      );
      expect(state.sound).not.toHaveBeenCalled();
    },
  );

  it("shows banners only for levels with notifications, and global Off closes and stops them", async () => {
    await using app = setup();
    state.mode = "sound";
    state.inApp = true;
    focused = true;
    state.overrides = {
      projects: {},
      threads: {
        [threadEntry("one", "quiet")]: "sound",
        [threadEntry("one", "shown")]: "notifications",
      },
    };
    state.toast.mockReturnValueOnce("shown-toast");
    app.start();
    state.shells.set("one", shell({ id: "quiet" }, { id: "shown" }));
    state.shells.set(
      "one",
      shell({ ...EVENTS.approval, id: "quiet" }, { ...EVENTS.approval, id: "shown" }),
    );
    expect(state.toast).toHaveBeenCalledTimes(1);
    expect(state.toast.mock.calls[0]?.[0]).toMatchObject({ title: "Approval needed" });

    state.mode = "off";
    app.changeSettings();
    expect(state.closeToast).toHaveBeenCalledWith("shown-toast");
    state.shells.set(
      "one",
      shell(
        { ...EVENTS.approval, id: "quiet" },
        { ...EVENTS.approval, id: "shown", pendingRequestId: "r2" },
      ),
    );
    expect(state.toast).toHaveBeenCalledTimes(1);
  });

  it("keys overrides by environment and id, so renames keep them and moved threads inherit anew", async () => {
    await using app = setup();
    state.mode = "notifications";
    state.overrides = {
      projects: { [projectEntry("one", "muted")]: "mute" },
      threads: { [threadEntry("two")]: "mute" },
    };
    app.start();
    state.shells.set("one", shell({ ...EVENTS.approval, title: "Renamed" }));
    state.shells.set("two", shell({ ...EVENTS.approval, title: "Renamed" }));
    expect(sentTitles()).toEqual(["Approval needed"]);

    state.shells.set("one", shell({ projectId: "muted" }));
    state.shells.set(
      "one",
      shell({ ...EVENTS.approval, projectId: "muted", pendingRequestId: "r2" }),
    );
    expect(sentTitles()).toEqual(["Approval needed"]);
  });

  it("drops a held background completion muted and unmuted before delivery, and never replays it", async () => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications-and-sound";
    app.start();
    const waking = (turnId: string, turnState: string, completedAt: string | null) => ({
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...toV2ThreadShell({
              ...thread,
              latestTurn: { turnId, state: turnState, completedAt },
            }),
            latestRunBackgroundWake: true,
          },
        ],
      }),
    });
    state.shells.set("one", waking("wake", "running", null));
    state.shells.set("one", waking("wake", "completed", "2026-09-13T07:00:09.000Z"));

    state.overrides = { projects: {}, threads: { [threadEntry()]: "mute" } };
    app.changeSettings();
    state.overrides = { projects: {}, threads: {} };
    app.changeSettings();
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(sentTitles()).toEqual([]);
    expect(state.sound).not.toHaveBeenCalled();
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(sentTitles()).toEqual([]);
  });

  it("drops a sound muted and unmuted while its audio decodes", async () => {
    await using app = setup();
    state.mode = "sound";
    app.start();
    state.shells.set("one", shell(EVENTS.approval));
    const shouldPlay = state.sound.mock.calls[0]?.[1] as () => boolean;
    expect(shouldPlay()).toBe(true);
    state.overrides = { projects: { [projectEntry()]: "mute" }, threads: {} };
    app.changeSettings();
    state.overrides = { projects: {}, threads: {} };
    app.changeSettings();
    expect(shouldPlay()).toBe(false);
  });

  it("muting one scope closes only its alerts and badge entries", async () => {
    await using app = setup();
    state.mode = "notifications";
    app.start();
    state.shells.set("one", shell({}, { id: "other", projectId: "elsewhere" }));
    state.shells.set(
      "one",
      shell(EVENTS.approval, { ...EVENTS.approval, id: "other", projectId: "elsewhere" }),
    );
    state.shells.set("two", shell(EVENTS.approval));
    expect(state.badge).toHaveBeenLastCalledWith(3);
    const [muted, other, elsewhere] = TestNotification.sent;

    state.overrides = { projects: { [projectEntry()]: "mute" }, threads: {} };
    app.changeSettings();
    expect(muted!.close).toHaveBeenCalled();
    expect(other!.close).not.toHaveBeenCalled();
    expect(elsewhere!.close).not.toHaveBeenCalled();
    expect(state.badge).toHaveBeenLastCalledWith(2);

    // Unmuting brings nothing back.
    state.overrides = { projects: {}, threads: {} };
    app.changeSettings();
    expect(TestNotification.sent).toHaveLength(3);
    expect(state.badge).toHaveBeenLastCalledWith(2);
  });

  it("starts and stops audio unlock listeners when an override changes and the global mode does not", async () => {
    await using app = setup();
    state.mode = "notifications";
    app.start();
    document.dispatchEvent(new Event("pointerdown"));
    expect(state.unlock).not.toHaveBeenCalled();

    state.overrides = { projects: {}, threads: { [threadEntry()]: "sound" } };
    app.changeSettings();
    document.dispatchEvent(new Event("pointerdown"));
    expect(state.unlock).toHaveBeenCalledTimes(1);

    state.overrides = { projects: {}, threads: {} };
    app.changeSettings();
    document.dispatchEvent(new Event("pointerdown"));
    expect(state.unlock).toHaveBeenCalledTimes(1);
  });

  const waking = (
    turnState: string,
    completedAt: string | null,
    overrides: Partial<typeof thread> = {},
  ) => ({
    status: "live",
    snapshot: Option.some({
      threads: [
        {
          ...toV2ThreadShell({
            ...thread,
            ...overrides,
            latestTurn: { turnId: "wake", state: turnState, completedAt },
          }),
          latestRunBackgroundWake: true,
        },
      ],
    }),
  });

  it.each([
    { name: "turned on during the grace period", before: false, during: [true] },
    {
      name: "turned off and on again during the grace period",
      before: true,
      during: [false, true],
    },
  ])("a held completion keeps the banner opt-in it had when $name", async ({ before, during }) => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications";
    state.inApp = before;
    focused = true;
    app.start();
    state.shells.set("one", waking("running", null));
    state.shells.set("one", waking("completed", "2026-09-13T07:00:09.000Z"));
    for (const inApp of during) {
      state.inApp = inApp;
      app.changeSettings();
    }
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS * 2);
    expect(state.toast).not.toHaveBeenCalled();
  });

  it("moving a thread into a muted project closes its alert and drops a held completion, even after it moves back", async () => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications";
    state.overrides = { projects: { [projectEntry("one", "muted")]: "mute" }, threads: {} };
    app.start();
    state.shells.set("one", shell(EVENTS.approval));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    state.shells.set("one", shell({ ...EVENTS.approval, projectId: "muted" }));
    expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
    expect(state.badge).toHaveBeenLastCalledWith(0);

    state.shells.set("one", waking("running", null));
    state.shells.set("one", waking("completed", "2026-09-13T07:00:09.000Z"));
    state.shells.set(
      "one",
      waking("completed", "2026-09-13T07:00:09.000Z", { projectId: "muted" }),
    );
    state.shells.set("one", waking("completed", "2026-09-13T07:00:09.000Z"));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS * 2);
    expect(sentTitles()).toEqual(["Approval needed"]);
  });

  it("muting the project of a thread that left the list still closes its alert", async () => {
    await using app = setup();
    state.mode = "notifications";
    app.start();
    state.shells.set("one", shell({}, { id: "other" }));
    state.shells.set("one", shell(EVENTS.approval, { id: "other" }));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    state.shells.set("one", shell({ id: "other" }));

    state.overrides = { projects: { [projectEntry()]: "mute" }, threads: {} };
    app.changeSettings();
    expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
    expect(state.badge).toHaveBeenLastCalledWith(0);
  });

  it("a thread moved to another project and then gone from the list follows its new project's mute", async () => {
    await using app = setup();
    state.mode = "notifications";
    app.start();
    state.shells.set("one", shell({}, { id: "other" }));
    state.shells.set("one", shell(EVENTS.approval, { id: "other" }));
    state.shells.set("one", shell({ ...EVENTS.approval, projectId: "moved" }, { id: "other" }));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    state.shells.set("one", shell({ id: "other" }));

    state.overrides = { projects: { [projectEntry("one", "moved")]: "mute" }, threads: {} };
    app.changeSettings();
    expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
    expect(state.badge).toHaveBeenLastCalledWith(0);
  });
});

describe("completion alerts limited to Chief and project Leads", () => {
  type RoleThread = Partial<typeof thread> & { readonly backgroundWake?: boolean };
  type RoleProject = { readonly id: string; readonly lead?: { threadId: string } | null };
  const PROJECTS: ReadonlyArray<RoleProject> = [
    { id: "project", lead: { threadId: "lead" } },
    { id: "unassigned", lead: null },
  ];
  const roleShell = (
    threads: ReadonlyArray<RoleThread>,
    projects: ReadonlyArray<RoleProject> = PROJECTS,
    status = "live",
  ) => ({
    status,
    snapshot: Option.some({
      threads: threads.map(({ backgroundWake, ...input }) => ({
        ...toV2ThreadShell({ ...thread, ...input }),
        ...(backgroundWake ? { latestRunBackgroundWake: true } : {}),
      })),
      projects: projects.map(({ id, lead }) => ({
        id,
        ...(lead === undefined ? {} : { lead: lead === null ? null : { ...lead, revision: 1 } }),
      })),
    }),
  });
  const chiefIs = (environmentId: string, threadId: string | null) =>
    registry.set(
      chiefAtom(environmentId),
      AsyncResult.success({ threadId, unreadCount: 0, canDesignate: true }),
    );
  const sounds = () => state.sound.mock.calls.map(([kind]) => kind);
  const tags = () => TestNotification.sent.map(({ options }) => options.tag);
  const tagOf = (environmentId: string, threadId: string) =>
    threadNotificationTag(EnvironmentId.make(environmentId), ThreadId.make(threadId));
  const ROLES: ReadonlyArray<RoleThread> = [
    { id: "chief", projectId: "elsewhere" },
    { id: "lead" },
    { id: "worker", title: "Chief" },
    { id: "delegate", title: "T3 Lead" },
    { id: "loose", projectId: "unassigned" },
  ];
  const completing = (second: number, ids: ReadonlyArray<string>, threads = ROLES) =>
    threads.map((entry) =>
      ids.includes(entry.id!) ? { ...entry, ...completedAt(second) } : entry,
    );

  function start(app: Awaited<ReturnType<typeof setup>>, scope = "chief-and-leads") {
    state.mode = "notifications-and-sound";
    state.scope = scope;
    app.start();
    state.shells.set("one", roleShell(ROLES));
    state.shells.set("two", roleShell([]));
    chiefIs("one", "chief");
  }

  it("keeps today's completion alerts when every thread may alert", async () => {
    await using app = setup();
    start(app, "all");
    state.shells.set("one", roleShell(completing(1, ["worker", "loose"])));
    expect(tags()).toEqual([tagOf("one", "worker"), tagOf("one", "loose")]);
    expect(sounds()).toEqual(["completion", "completion"]);
  });

  it("alerts Chief with the chime and the Lead with the regular sound, and suppresses every other thread", async () => {
    await using app = setup();
    using warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    start(app);
    state.shells.set(
      "one",
      roleShell(completing(1, ["chief", "lead", "worker", "delegate", "loose"])),
    );
    expect(tags()).toEqual([tagOf("one", "chief"), tagOf("one", "lead")]);
    expect(sounds()).toEqual(["chief", "completion"]);
    // Suppressed completions add nothing to the app badge.
    expect(state.badge).toHaveBeenLastCalledWith(2);
    // Every binding was known, so nothing is degraded.
    expect(warn).not.toHaveBeenCalled();
  });

  it("a thread created and completing before any binding names it stays suppressed", async () => {
    await using app = setup();
    start(app);
    state.shells.set("one", roleShell([...ROLES, { id: "fresh" }]));
    state.shells.set("one", roleShell(completing(1, ["fresh"], [...ROLES, { id: "fresh" }])));
    expect(tags()).toEqual([]);
    expect(sounds()).toEqual([]);
  });

  it("follows a Lead reassigned between runs", async () => {
    await using app = setup();
    start(app);
    const threads: ReadonlyArray<RoleThread> = [{ id: "lead" }, { id: "next" }];
    state.shells.set("one", roleShell(completing(1, ["lead"], threads)));
    expect(tags()).toEqual([tagOf("one", "lead")]);

    const reassigned = [{ id: "project", lead: { threadId: "next" } }];
    state.shells.set("one", roleShell(completing(2, ["lead"], threads), reassigned));
    expect(tags()).toEqual([tagOf("one", "lead")]);
    state.shells.set(
      "one",
      roleShell(
        [
          { id: "lead", ...completedAt(2) },
          { id: "next", ...completedAt(3) },
        ],
        reassigned,
      ),
    );
    expect(tags()).toEqual([tagOf("one", "lead"), tagOf("one", "next")]);
  });

  it("keeps the decision a held completion made when the Lead moves during its grace", async () => {
    await using app = setup();
    using _timers = fakeTimers();
    start(app);
    const waking = (turnState: string, completedAtValue: string | null) => ({
      id: "lead",
      backgroundWake: true,
      latestTurn: { turnId: "wake", state: turnState, completedAt: completedAtValue },
    });
    state.shells.set("one", roleShell([waking("running", null), { id: "next" }]));
    state.shells.set(
      "one",
      roleShell([waking("completed", "2026-09-13T07:00:09.000Z"), { id: "next" }]),
    );
    state.shells.set(
      "one",
      roleShell(
        [waking("completed", "2026-09-13T07:00:09.000Z"), { id: "next" }],
        [{ id: "project", lead: { threadId: "next" } }],
      ),
    );
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(tags()).toEqual([tagOf("one", "lead")]);
    expect(sounds()).toEqual(["completion"]);
  });

  it("suppresses the threads of a project with no Lead, without reporting it degraded", async () => {
    await using app = setup();
    using warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    start(app);
    state.shells.set("one", roleShell(completing(1, ["loose"])));
    expect(tags()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips while the Lead is unknown, reports it degraded, and never replays it once known", async () => {
    await using app = setup();
    using warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    start(app);
    const unknownLead = [{ id: "project" }];
    state.shells.set("one", roleShell(ROLES, unknownLead));
    state.shells.set("one", roleShell(completing(1, ["lead"]), unknownLead));
    expect(tags()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "[thread-notifications] completion alerts degraded",
      expect.objectContaining({ binding: "lead", reason: "binding-unknown" }),
    );

    // The resync names the Lead: the skipped run stays skipped, the next one alerts.
    state.shells.set("one", roleShell(completing(1, ["lead"])));
    expect(tags()).toEqual([]);
    state.shells.set("one", roleShell(completing(2, ["lead"])));
    expect(tags()).toEqual([tagOf("one", "lead")]);
  });

  it("distrusts Chief after a reconnect until the stream sends it again, without replaying", async () => {
    await using app = setup();
    using warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    start(app);
    state.shells.set("one", roleShell(completing(1, ["chief"])));
    expect(sounds()).toEqual(["chief"]);

    state.shells.set("one", roleShell(completing(1, ["chief"]), PROJECTS, "synchronizing"));
    state.shells.set("one", roleShell(completing(2, ["chief"])));
    expect(sounds()).toEqual(["chief"]);
    expect(warn).toHaveBeenCalledWith(
      "[thread-notifications] completion alerts degraded",
      expect.objectContaining({ binding: "chief" }),
    );

    chiefIs("one", "chief");
    state.shells.set("one", roleShell(completing(2, ["chief"])));
    expect(sounds()).toEqual(["chief"]);
    state.shells.set("one", roleShell(completing(3, ["chief"])));
    expect(sounds()).toEqual(["chief", "chief"]);
  });

  it("presents a replayed Chief completion only once after a reconnect", async () => {
    await using app = setup();
    start(app);
    state.shells.set("one", roleShell(completing(1, ["chief"])));
    state.shells.set("one", roleShell(completing(1, ["chief"]), PROJECTS, "synchronizing"));
    chiefIs("one", "chief");
    state.shells.set("one", roleShell(completing(1, ["chief"])));
    expect(sounds()).toEqual(["chief"]);
    expect(tags()).toEqual([tagOf("one", "chief")]);
  });

  it("global Off silences Chief and Leads too", async () => {
    await using app = setup();
    start(app);
    state.mode = "off";
    state.inApp = true;
    app.changeSettings();
    state.shells.set("one", roleShell(completing(1, ["chief", "lead"])));
    expect(tags()).toEqual([]);
    expect(sounds()).toEqual([]);
    expect(state.toast).not.toHaveBeenCalled();
  });

  it("matches the environment as well as the thread", async () => {
    await using app = setup();
    start(app);
    chiefIs("two", "other");
    const twin: ReadonlyArray<RoleThread> = [{ id: "chief", projectId: "elsewhere" }];
    state.shells.set("two", roleShell(twin));
    state.shells.set("two", roleShell(completing(1, ["chief"], twin)));
    state.shells.set("one", roleShell(completing(1, ["chief"])));
    expect(tags()).toEqual([tagOf("one", "chief")]);
  });

  it("an explicit mute beats a role match", async () => {
    await using app = setup();
    start(app);
    state.overrides = { projects: {}, threads: { [threadEntry("one", "chief")]: "mute" } };
    app.changeSettings();
    state.shells.set("one", roleShell(completing(1, ["chief"])));
    expect(tags()).toEqual([]);
    expect(sounds()).toEqual([]);
  });

  it("leaves approval and failure alerts from every thread as they are", async () => {
    await using app = setup();
    start(app);
    state.shells.set(
      "one",
      roleShell([
        { id: "worker", ...EVENTS.approval },
        { id: "loose", ...EVENTS.failure },
      ]),
    );
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread failed",
    ]);
  });

  it("filters banners too, and still skips the banner for the thread on screen", async () => {
    await using app = setup();
    start(app);
    state.inApp = true;
    app.changeSettings();
    focused = true;
    state.shells.set("one", roleShell(completing(1, ["chief", "worker"])));
    expect(state.toast).toHaveBeenCalledTimes(1);
    expect(state.toast.mock.calls[0]?.[0]).toMatchObject({ description: "Test thread" });

    app.openThread("one", "lead");
    state.shells.set("one", roleShell(completing(2, ["lead"])));
    expect(state.toast).toHaveBeenCalledTimes(1);
  });
});

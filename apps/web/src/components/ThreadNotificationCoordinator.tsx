import { msg } from "gt-react";
import { m } from "../i18n/messages";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  type EnvironmentShellState,
  projectLeadFromShellState,
} from "@t3tools/client-runtime/state/shell";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { AnyRouter } from "@tanstack/react-router";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Option from "effect/Option";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { isWindowsPlatform } from "../lib/utils";
import { environmentSummaries } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import {
  createNotificationEligibility,
  type NotificationEligibilityHold,
  reachableNotificationChannels,
  resolveNotificationMode,
} from "../notificationOverrides";
import {
  playNotificationSound,
  setNotificationBadge,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../threadNotifications";
import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import { resolveSidebarThreadStatus, type SidebarThreadStatus } from "./Sidebar.logic";
import {
  type ChiefBinding,
  createThreadNotificationGate,
  decideCompletionRole,
  isSnoozedForNotification,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";
import { toastManager } from "./ui/toast";

interface NotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: SidebarThreadStatus;
}

type ToastId = ReturnType<typeof toastManager.add>;

/** A held alert's channels, and whether a completion decided as Chief's plays the chime. */
interface ThreadAlertHold extends NotificationEligibilityHold {
  readonly chime: boolean;
}

const UNKNOWN_CHIEF: ChiefBinding = { _tag: "Unknown" };
const SILENT = { os: false, sound: false, banner: false };

interface WatchedEnvironment {
  unsubscribe: () => void;
  previous: Map<ThreadId, NotificationState>;
  reconnecting: boolean;
  /** The latest shell state, read for its project Leads when a completion is decided. */
  shell: EnvironmentShellState | null;
  /** Watched only while completion alerts are limited to Chief and Leads. */
  chief: { unsubscribe: () => void; binding: ChiefBinding } | null;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId, ThreadAlertHold>>;
}

/**
 * Turns thread status transitions in every connected environment into sounds, in-app toasts,
 * and desktop notifications, and keeps the dock badge in step with the unread ones.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const pending = new Map<
    string,
    {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      projectId: ProjectId | null;
      notification: Notification;
    }
  >();
  const watched = new Map<EnvironmentId, WatchedEnvironment>();
  const eligibility = createNotificationEligibility();
  // The thread's current project, so a moved thread inherits from its new project. A thread that
  // left the list (deleted, or now shown under its parent) keeps the project its alert recorded.
  const threadProject = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    recorded: ProjectId | null = null,
  ) => watched.get(environmentId)?.previous.get(threadId)?.thread.projectId ?? recorded;
  const resolveThread = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    recorded: ProjectId | null = null,
  ) =>
    resolveNotificationMode(getClientSettings(), {
      environmentId,
      threadId,
      projectId: threadProject(environmentId, threadId, recorded),
    });
  // Each unknown binding is reported once until it is known again.
  const degradedReported = new Set<string>();
  const reportDegraded = (environmentId: EnvironmentId, binding: "chief" | "lead") => {
    const key = `${environmentId}:${binding}`;
    if (degradedReported.has(key)) return;
    degradedReported.add(key);
    console.warn("[thread-notifications] completion alerts degraded", {
      environmentId,
      binding,
      reason: "binding-unknown",
    });
  };
  // Decided once at the completion; the grace gate keeps the decision and never re-resolves it.
  const completionRole = (environmentId: EnvironmentId, threadId: ThreadId) => {
    if (getClientSettings().completionAlertScope !== "chief-and-leads") return "any" as const;
    const entry = watched.get(environmentId);
    const projectId = entry?.previous.get(threadId)?.thread.projectId ?? null;
    const lead =
      projectId === null
        ? ({ _tag: "None" } as const)
        : entry?.shell
          ? projectLeadFromShellState(entry.shell, projectId)
          : ({ _tag: "Unknown" } as const);
    const { role, degraded } = decideCompletionRole(
      threadId,
      entry?.chief?.binding ?? UNKNOWN_CHIEF,
      lead,
    );
    for (const binding of degraded) reportDegraded(environmentId, binding);
    return role;
  };
  // The in-app banner opt-in is part of what an alert was eligible for when its event happened.
  const holdThread = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    kind: ThreadNotificationKind,
  ): ThreadAlertHold => {
    const role = kind === "completion" ? completionRole(environmentId, threadId) : "any";
    const hold = eligibility.hold(() => {
      if (role === "skip") return SILENT;
      const resolved = resolveThread(environmentId, threadId);
      return {
        ...resolved,
        banner: resolved.banner && getClientSettings().inAppNotificationsEnabled,
      };
    });
    return { ...hold, chime: role === "chief" };
  };

  const trackNotification = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    projectId: ProjectId | null,
    notification: Notification,
  ) => {
    pending.get(notification.tag)?.notification.close();
    pending.set(notification.tag, { environmentId, threadId, projectId, notification });
    setNotificationBadge(pending.size);
  };
  // Toasts by thread key, so hiding or opening a thread, or removing its environment, closes them.
  const openToasts = new Map<string, { projectId: ProjectId | null; ids: Array<ToastId> }>();
  const forgetToast = (key: string, toastId: ToastId) => {
    const open = openToasts.get(key);
    if (!open) return;
    const ids = open.ids.filter((id) => id !== toastId);
    if (ids.length === 0) openToasts.delete(key);
    else openToasts.set(key, { ...open, ids });
  };
  const closeToasts = (shouldClose: (key: string, projectId: ProjectId | null) => boolean) => {
    for (const [key, open] of openToasts) {
      if (!shouldClose(key, open.projectId)) continue;
      for (const toastId of open.ids) toastManager.close(toastId);
      openToasts.delete(key);
    }
  };
  const activeThread = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
  const closeOpenedThreadToasts = () => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return;
    const opened = threadKey({ environmentId, threadId });
    closeToasts((key) => key === opened);
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldClose = (key: string) => hidden.has(key) || (live !== null && !live.has(key));
    closeToasts(shouldClose);
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (!shouldClose(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
  };
  const clearPending = () => {
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
    setNotificationBadge(0);
  };

  const present = (
    environmentId: EnvironmentId,
    state: NotificationState,
    kind: ThreadNotificationKind,
    hold: ThreadAlertHold,
  ) => {
    const { thread, status } = state;
    if (
      registry
        .get(environmentThreadShells.hiddenThreadKeysAtom)
        .has(threadKey({ environmentId, threadId: thread.id }))
    ) {
      hold.release();
      return;
    }
    const channels = hold.current();
    const active = activeThread();
    const title =
      kind === "completion"
        ? m(msg("Thread completed"))
        : status === "approval"
          ? m(msg("Approval needed"))
          : status === "limited"
            ? m(msg("Usage limit reached"))
            : status === "failed"
              ? m(msg("Thread failed"))
              : status === "request"
                ? m(msg("Guest request"))
                : m(msg("Input needed"));
    if (channels.sound) {
      // Checked again once the audio decodes, against everything since the event.
      void Promise.resolve(
        playNotificationSound(hold.chime ? "chief" : kind, () => hold.current().sound),
      ).finally(hold.release);
    } else {
      hold.release();
    }
    if (
      channels.banner &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      (active.environmentId !== environmentId || active.threadId !== thread.id)
    ) {
      const toastKey = threadKey({ environmentId, threadId: thread.id });
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastKey, toastId),
        type: kind === "completion" ? "success" : status === "failed" ? "error" : "warning",
        title,
        description: thread.title,
        data: {
          hideCopyButton: true,
          leadingIcon:
            kind === "completion" ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : status === "approval" ? (
              <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "limited" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "failed" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ) : (
              <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId, threadId: thread.id },
            });
          },
        },
      });
      openToasts.set(toastKey, {
        projectId: thread.projectId,
        ids: [...(openToasts.get(toastKey)?.ids ?? []), toastId],
      });
      return;
    }
    if (
      !channels.os ||
      (document.visibilityState === "visible" && document.hasFocus()) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    try {
      const notification = new Notification(title, {
        body: thread.title,
        tag: threadNotificationTag(environmentId, thread.id),
        silent: true,
        // Windows drops clicks after a toast moves into Notification Center.
        requireInteraction: kind === "completion" && isWindowsPlatform(navigator.platform),
      });
      trackNotification(environmentId, thread.id, thread.projectId, notification);
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId: thread.id },
        });
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const observeThreads = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, NotificationState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const subagentRequests = registry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const changed: Array<[NotificationState | undefined, NotificationState]> = [];
    const moved: Array<NotificationState> = [];
    for (const rawThread of threads) {
      if (
        isShownUnderParent(
          { environmentId, threadId: rawThread.id },
          rawThread.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        prior.subagentRequest === subagentRequest
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      let status = resolveSidebarThreadStatus(thread);
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      const needsAttention =
        status === "input" ||
        status === "request" ||
        status === "approval" ||
        status === "failed" ||
        status === "limited";
      const requestId = needsAttention ? resolveBackgroundThreadRequest(thread).requestId : null;
      // Queued messages become the latest run while a request stays pending, so a request
      // with an id is keyed by that id alone and announces once.
      const attention = !needsAttention
        ? null
        : requestId !== null
          ? `${status}:${requestId}`
          : `${thread.latestRun?.runId ?? ""}:${status}`;
      const completed = status === "ready" && thread.latestRun?.status === "completed";
      const settled = completed && !monitorHoldsWakeCompletion(rawThread);
      const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
      const state = {
        raw: rawThread,
        subagentRequest,
        thread,
        status,
        attention,
        requestId,
        settled,
        completedAt: settled ? completedAt : null,
        backgroundWake: rawThread.latestRunBackgroundWake === true,
      };
      next.set(thread.id, state);
      changed.push([prior, state]);
      if (prior !== undefined && prior.thread.projectId !== thread.projectId) moved.push(state);
    }
    entry.reconnecting = false;
    entry.previous = next;
    // A thread that moved into a muted project loses its held and open alerts as a mute would.
    if (moved.length > 0) {
      // Recorded projects follow the move, for when the thread later leaves the list.
      for (const { thread } of moved) {
        for (const alert of pending.values()) {
          if (alert.environmentId === environmentId && alert.threadId === thread.id)
            alert.projectId = thread.projectId;
        }
        const open = openToasts.get(threadKey({ environmentId, threadId: thread.id }));
        if (open) open.projectId = thread.projectId;
      }
      eligibility.refresh();
      reconcileAlerts();
    }
    entry.gate.retain(new Set(next.keys()));
    const now = Date.now();
    for (const [prior, state] of changed) {
      entry.gate.observe(state.thread.id, prior, state, {
        archived: state.thread.archivedAt !== null,
        quiet: state.raw.latestRunStopRequested === true,
        snoozed: isSnoozedForNotification(state.thread, state.completedAt, now),
      });
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      previous: new Map(),
      reconnecting: false,
      shell: null,
      chief: null,
      unsubscribe: () => {},
      gate: createThreadNotificationGate<ThreadId, ThreadAlertHold>(
        (threadId, kind, held) => {
          const state = entry.previous.get(threadId);
          if (state)
            present(environmentId, state, kind, held ?? holdThread(environmentId, threadId, kind));
          else held?.release();
        },
        {
          // Only wake completions are held.
          capture: (threadId) => holdThread(environmentId, threadId, "completion"),
          discard: (held) => held.release(),
        },
      ),
    };
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const unsubscribeShell = registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        entry.shell = shell;
        threads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (threads !== null) {
          degradedReported.delete(`${environmentId}:lead`);
          observeThreads(environmentId, entry, threads);
          return;
        }
        entry.reconnecting = true;
        // A Chief binding heard before the drop is not trusted until the stream sends it again.
        if (entry.chief) entry.chief.binding = UNKNOWN_CHIEF;
        entry.gate.pause();
      },
      { immediate: true },
    );
    const reobserve = () => {
      if (threads !== null) observeThreads(environmentId, entry, threads);
    };
    const unsubscribeRequests = registry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );
    const unsubscribeDelegated = registry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );
    entry.unsubscribe = () => {
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeDelegated();
      entry.chief?.unsubscribe();
      entry.chief = null;
      entry.gate.clear();
    };
    return entry;
  };

  const watchChief = (environmentId: EnvironmentId, entry: WatchedEnvironment) => {
    const chief: NonNullable<WatchedEnvironment["chief"]> = {
      binding: UNKNOWN_CHIEF,
      unsubscribe: () => {},
    };
    entry.chief = chief;
    let first = true;
    chief.unsubscribe = registry.subscribe(
      serverEnvironment.chiefInboxStatus({ environmentId, input: {} }),
      (result) => {
        // A value already held while the shell is not live may predate the last drop.
        const trusted = !first || entry.shell?.status === "live";
        first = false;
        // Each stream emission is a new result, so a resend after reconnect is heard too.
        chief.binding =
          trusted && AsyncResult.isSuccess(result)
            ? { _tag: "Known", threadId: result.value.threadId }
            : UNKNOWN_CHIEF;
        if (chief.binding._tag === "Known") degradedReported.delete(`${environmentId}:chief`);
      },
      { immediate: true },
    );
  };
  // Chief's binding streams only while completion alerts are limited to Chief and Leads.
  const syncChiefWatches = () => {
    const limited = getClientSettings().completionAlertScope === "chief-and-leads";
    for (const [environmentId, entry] of watched) {
      if (limited && entry.chief === null) watchChief(environmentId, entry);
      if (!limited && entry.chief !== null) {
        entry.chief.unsubscribe();
        entry.chief = null;
      }
    }
  };

  const syncEnvironments = () => {
    // Global Off silences banners too, whatever the in-app opt-in says.
    const enabled = getClientSettings().notificationMode !== "off";
    if (!enabled) closeToasts(() => true);
    const environmentIds = enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [];
    const activeIds = new Set(environmentIds);
    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
    syncChiefWatches();
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeToasts((key) => !activeIds.has(parseThreadKey(key).environmentId));
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (activeIds.has(entry.environmentId)) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
  };

  // Closes only alerts whose own scope no longer allows them; others and their badge entries stay.
  function reconcileAlerts() {
    const { inAppNotificationsEnabled } = getClientSettings();
    closeToasts((key, projectId) => {
      const { environmentId, threadId } = parseThreadKey(key);
      return (
        !inAppNotificationsEnabled || !resolveThread(environmentId, threadId, projectId).banner
      );
    });
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (resolveThread(entry.environmentId, entry.threadId, entry.projectId).os) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
  }

  // Listeners that exist only while some scope can use their channel.
  let osListeners: (() => void) | null = null;
  let soundListeners: (() => void) | null = null;
  const applyListeners = () => {
    const reachable = reachableNotificationChannels(getClientSettings());
    if (reachable.os !== (osListeners !== null)) {
      osListeners?.();
      osListeners = null;
      if (reachable.os) {
        const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(clearPending);
        window.addEventListener("focus", clearPending);
        osListeners = () => {
          unsubscribeBadgeClear?.();
          window.removeEventListener("focus", clearPending);
          clearPending();
        };
      }
    }
    if (reachable.sound !== (soundListeners !== null)) {
      soundListeners?.();
      soundListeners = null;
      if (reachable.sound) {
        // Electron's default autoplay policy needs no gesture, unlike browsers.
        if (window.desktopBridge) unlockNotificationAudio();
        document.addEventListener("pointerdown", unlockNotificationAudio);
        document.addEventListener("keydown", unlockNotificationAudio);
        soundListeners = () => {
          document.removeEventListener("pointerdown", unlockNotificationAudio);
          document.removeEventListener("keydown", unlockNotificationAudio);
        };
      }
    }
  };

  const onSettings = () => {
    eligibility.refresh();
    reconcileAlerts();
    applyListeners();
    syncEnvironments();
  };
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncEnvironments();
    },
  );
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadToasts);
  onSettings();

  return () => {
    unsubscribeSettings();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    osListeners?.();
    soundListeners?.();
    closeToasts(() => true);
  };
}

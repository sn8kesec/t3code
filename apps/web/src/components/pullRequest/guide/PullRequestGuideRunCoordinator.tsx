import { msg } from "gt-react";
import type { AnyRouter } from "@tanstack/react-router";
import type { PullRequestReviewGuideResult } from "@t3tools/contracts";
import { CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";

import { getClientSettings, subscribeClientSettings } from "~/hooks/useSettings";
import {
  createNotificationEligibility,
  type NotificationScope,
  resolveNotificationMode,
} from "~/notificationOverrides";
import { observedPullRequestTitle, pullRequestEnvironment } from "~/state/pullRequests";
import { playNotificationSound } from "~/threadNotifications";

import { toastManager } from "../../ui/toast";
import { readPullRequestListPreferences } from "../pullRequestListPreferences";
import { useGuideRunStore, type GuideRunWatch } from "./guideRunStore";
import { m } from "~/i18n/messages";

const RUN_POLL_MS = 5_000;
const UNSEEN_RUN_MS = 60_000;

// The detail panel marks the guide tab it has on screen.
function isGuideShown(runKey: string): boolean {
  return document.querySelector(`[data-guide-shown="${CSS.escape(runKey)}"]`) !== null;
}

type ToastId = ReturnType<typeof toastManager.add>;

/** Open guide alerts, kept so an override change can close the ones its project no longer allows. */
interface GuideAlerts {
  readonly eligibility: ReturnType<typeof createNotificationEligibility>;
  readonly toasts: Map<ToastId, NotificationScope>;
  readonly notifications: Map<Notification, NotificationScope>;
}

/** Polls every watched guide run and announces each one when it settles. App-lifetime. */
export function startGuideRunNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const alerts: GuideAlerts = {
    eligibility: createNotificationEligibility(),
    toasts: new Map(),
    notifications: new Map(),
  };
  const unsubscribeSettings = subscribeClientSettings(() => {
    alerts.eligibility.refresh();
    const settings = getClientSettings();
    for (const [toastId, scope] of alerts.toasts) {
      if (resolveNotificationMode(settings, scope).banner) continue;
      alerts.toasts.delete(toastId);
      toastManager.close(toastId);
    }
    for (const [notification, scope] of alerts.notifications) {
      if (resolveNotificationMode(settings, scope).os) continue;
      alerts.notifications.delete(notification);
      notification.close();
    }
  });
  const running = new Map<string, () => void>();
  const sync = (watches: Readonly<Record<string, GuideRunWatch>>) => {
    for (const [key, stop] of running) {
      if (watches[key] !== undefined) continue;
      running.delete(key);
      stop();
    }
    for (const [key, watch] of Object.entries(watches)) {
      if (running.has(key)) continue;
      const stop = watchGuideRun(registry, router, alerts, key, watch);
      // The first read can settle the run before it is recorded as running.
      if (useGuideRunStore.getState().watches[key] === watch) running.set(key, stop);
      else stop();
    }
  };
  sync(useGuideRunStore.getState().watches);
  const unsubscribe = useGuideRunStore.subscribe((state, previous) => {
    if (state.watches !== previous.watches) sync(state.watches);
  });
  return () => {
    unsubscribe();
    unsubscribeSettings();
    for (const stop of running.values()) stop();
    running.clear();
  };
}

function watchGuideRun(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  alerts: GuideAlerts,
  runKey: string,
  watch: GuideRunWatch,
): () => void {
  const atom = pullRequestEnvironment.reviewGuide({
    environmentId: watch.environmentId,
    input: watch.reference,
  });
  let sawRunning = watch.answeredRunning === true;
  let subscribing = true;
  let seen: PullRequestReviewGuideResult | null = null;
  const onGuide = (data: PullRequestReviewGuideResult) => {
    if (data.run?._tag === "Running") {
      sawRunning = true;
      return;
    }
    const failure =
      data.run?._tag === "Failed" && data.run.failedAt !== watch.previousFailedAt
        ? data.run.detail
        : null;
    const written =
      failure === null && data.guide !== null && data.guide.generatedAt !== watch.previousGuideAt;
    if (failure === null && !written) {
      if (sawRunning || Date.now() - watch.since > UNSEEN_RUN_MS) {
        useGuideRunStore.getState().settle(runKey);
      }
      return;
    }
    const store = useGuideRunStore.getState();
    store.settle(runKey);
    // A saved project override applies by id even while the project itself is not loaded.
    const scope: NotificationScope = {
      environmentId: watch.environmentId,
      projectId: watch.reference.projectId,
    };
    const hold = alerts.eligibility.hold(() => resolveNotificationMode(getClientSettings(), scope));
    const channels = hold.current();
    const looking = document.visibilityState === "visible" && document.hasFocus();
    if (looking && isGuideShown(runKey)) return;

    const title = failure === null ? m(msg("Review guide ready")) : m(msg("Review guide failed"));
    const body =
      watch.title ??
      observedPullRequestTitle(registry, watch.environmentId, watch.reference) ??
      `${watch.reference.repository} #${watch.reference.number}`;
    const open = () => {
      useGuideRunStore.getState().showPageDetailTab(runKey, "guide");
      void router.navigate({
        to: "/pull-requests",
        search: {
          ...readPullRequestListPreferences(),
          repository: watch.reference.repository,
          number: watch.reference.number,
          selectedProjectId: watch.reference.projectId,
          selectedEnvironmentId: watch.environmentId,
          ...(watch.reference.host === undefined ? {} : { selectedHost: watch.reference.host }),
        },
      });
    };
    if (channels.sound) {
      void Promise.resolve(
        playNotificationSound(
          failure === null ? "completion" : "input",
          () => hold.current().sound,
        ),
      ).finally(hold.release);
    } else {
      hold.release();
    }
    if (looking) {
      if (!channels.banner) return;
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => {
          alerts.toasts.delete(toastId);
        },
        type: failure === null ? "success" : "error",
        title,
        description: failure === null ? body : `${body}: ${failure}`,
        data: {
          hideCopyButton: true,
          leadingIcon:
            failure === null ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open guide")),
          onClick: () => {
            toastManager.close(toastId);
            open();
          },
        },
      });
      alerts.toasts.set(toastId, scope);
      return;
    }
    if (
      !channels.os ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    try {
      const notification = new Notification(title, { body, tag: `guide:${runKey}`, silent: true });
      alerts.notifications.set(notification, scope);
      notification.addEventListener("close", () => alerts.notifications.delete(notification));
      notification.addEventListener("click", () => {
        alerts.notifications.delete(notification);
        notification.close();
        window.focus();
        open();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };
  const unsubscribe = registry.subscribe(
    atom,
    (result) => {
      const data = AsyncResult.getOrElse(result, () => null);
      if (data === null || data === seen) return;
      seen = data;
      if (subscribing && watch.answeredRunning === true) return;
      onGuide(data);
    },
    { immediate: true },
  );
  subscribing = false;
  const timer = setInterval(() => registry.refresh(atom), RUN_POLL_MS);
  return () => {
    clearInterval(timer);
    unsubscribe();
  };
}

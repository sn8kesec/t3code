import { useAtomValue } from "@effect/atom-react";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  BoardRefreshError,
  type BoardPublishedView,
  type BoardRefreshStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { randomUUID } from "~/lib/utils";
import { boardRefreshAvailableAtom, serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";

const isBoardRefreshError = Schema.is(BoardRefreshError);
const isTransportFailure = Schema.is(
  Schema.Union([ConnectionTransientError, EnvironmentRpcUnavailableError]),
);
const POLL_MS = 1_000;
const MAX_STATUS_INTERVAL_MS = 10_000;
const MAX_STATUS_RETRIES = 3;
const JOB_WAIT_MS = 12 * 60_000;
const PUBLICATION_WAIT_MS = 15_000;

type RefreshState =
  | { readonly phase: "idle" | "starting" | "unavailable" | "unregistered" | "timeout" }
  | { readonly phase: "job"; readonly job: BoardRefreshStatus; readonly readBy: number };

export function useBoardRefresh({
  environmentId,
  view,
  reload,
}: {
  environmentId: EnvironmentId | null;
  view: BoardPublishedView | null;
  reload: () => void;
}) {
  const hasPermission = useAtomValue(serverEnvironment.boardRefresh.permissionAtom(environmentId));
  const available = useAtomValue(boardRefreshAvailableAtom(environmentId));
  const canRefresh = hasPermission && available;
  const run = useAtomCommand(serverEnvironment.boardRefresh, {
    reportFailure: false,
    reportDefect: false,
  });
  const [state, setState] = useState<RefreshState>({ phase: "idle" });
  const [publicationTimedOut, setPublicationTimedOut] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  const request = useRef<{ id: string; acknowledged: boolean } | null>(null);
  const reloadView = useEffectEvent(reload);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel in-flight reads when the environment-keyed Board unmounts
  useEffect(() => {
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, []);

  const job = state.phase === "job" ? state.job : null;
  const readBy = state.phase === "job" ? state.readBy : 0;
  const published =
    job?.generation != null &&
    view !== null &&
    view.lineage === job.lineage &&
    view.generation >= job.generation;
  const awaitingPublication = job?.generation != null && !published && !publicationTimedOut;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- wait for the published file to catch up with the job result
  useEffect(() => {
    if (!awaitingPublication) return;
    reloadView();
    const timer = window.setInterval(() => {
      if (Date.now() >= readBy) setPublicationTimedOut(true);
      else reloadView();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [awaitingPublication, readBy]);

  const start = async () => {
    if (!canRefresh || environmentId === null || inFlight.current !== null || awaitingPublication)
      return;
    const controller = new AbortController();
    const signal = controller.signal;
    inFlight.current = controller;
    const current = request.current ?? { id: randomUUID(), acknowledged: false };
    request.current = current;
    setPublicationTimedOut(false);
    setState({ phase: "starting" });
    const deadline = Date.now() + JOB_WAIT_MS;
    const track = async () => {
      let interval = POLL_MS;
      let failures = 0;
      while (!signal.aborted) {
        const op = current.acknowledged ? "status" : "request";
        const result = await run({ environmentId, input: { id: current.id, op } }, { signal });
        if (signal.aborted) return;
        if (result._tag !== "Success") {
          const error = squashAtomCommandFailure(result);
          const reason = isBoardRefreshError(error) ? error.reason : null;
          const retryable = reason === "job_unavailable" || isTransportFailure(error);
          if (
            current.acknowledged &&
            retryable &&
            failures < MAX_STATUS_RETRIES &&
            Date.now() < deadline
          ) {
            failures += 1;
            await new Promise<void>((resolve) => window.setTimeout(resolve, interval));
            interval = Math.min(interval * 2, MAX_STATUS_INTERVAL_MS);
            continue;
          }
          setState({
            phase: reason === "unregistered" ? "unregistered" : "unavailable",
          });
          return;
        }
        const job = result.value;
        failures = 0;
        setState({ phase: "job", job, readBy: Date.now() + PUBLICATION_WAIT_MS });
        if (job.state !== "queued" && job.state !== "running") {
          request.current = null;
          return;
        }
        current.acknowledged = true;
        if (Date.now() >= deadline) {
          setState({ phase: "timeout" });
          return;
        }
        await new Promise<void>((resolve) => window.setTimeout(resolve, interval));
        interval = Math.min(interval * 2, MAX_STATUS_INTERVAL_MS);
      }
    };
    await track().catch(() => {
      if (!signal.aborted) setState({ phase: "unavailable" });
    });
    if (inFlight.current === controller) inFlight.current = null;
  };

  if (!canRefresh) return null;

  const running = state.phase === "starting" || job?.state === "queued" || job?.state === "running";
  const failedSources =
    job?.sources.filter(({ result }) => result !== "ok" && result !== "superseded") ?? [];
  let status: ReactNode;
  if (running) status = <T>Refreshing Board…</T>;
  else if (awaitingPublication) status = <T>Loading refreshed Board…</T>;
  else if (published && job?.state === "done" && failedSources.length === 0)
    status = <T>Board refreshed</T>;
  else if (state.phase === "unregistered")
    status = <T>Board refresh is not configured on this environment.</T>;
  else if (state.phase === "timeout")
    status = <T>The Board refresh is still pending. Try again to check its status.</T>;
  else if (publicationTimedOut && !published)
    status = <T>The refresh finished, but the new Board could not be loaded.</T>;
  else if (job?.state === "done" && failedSources.length > 0)
    status = <T>Board refreshed with source failures.</T>;
  else if (state.phase === "unavailable" || job !== null)
    status = <T>Board refresh failed. Try again.</T>;

  return {
    status,
    failedSources: failedSources.map(({ name }) => name),
    button: (
      <Button
        size="sm"
        variant="ghost"
        className="[-webkit-app-region:no-drag]"
        disabled={running || awaitingPublication}
        onClick={() => void start()}
      >
        <T>Refresh</T>
      </Button>
    ),
  };
}

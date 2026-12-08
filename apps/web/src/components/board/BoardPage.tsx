import { BoardPublishedView, type EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T } from "gt-react";
import type { ReactNode } from "react";

import { isElectron } from "~/env";
import { boardPanelRef } from "~/rightPanelStore";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useEnvironment, usePrimaryEnvironmentId } from "~/state/environments";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";

import ChatMarkdown from "../ChatMarkdown";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { BoardLinkPanel } from "./BoardLinkPanel";
import { BoardPanel } from "./BoardPanel";
import { useBoardRefresh } from "./BoardRefresh";

const BOARD_DIRECTORY = "~/.local/share/chief/board";
const decodeView = Schema.decodeUnknownOption(Schema.fromJsonString(BoardPublishedView));

function BoardMessage({ children, role }: { children: ReactNode; role?: "alert" }) {
  return (
    <p className="shrink-0 px-4 py-3 text-sm wrap-anywhere text-muted-foreground" role={role}>
      {children}
    </p>
  );
}

export function BoardPage({
  requestedEnvironmentId,
}: {
  requestedEnvironmentId: EnvironmentId | undefined;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = requestedEnvironmentId ?? primaryEnvironmentId;
  return <BoardEnvironmentPage key={environmentId} environmentId={environmentId} />;
}

function BoardEnvironmentPage({ environmentId }: { environmentId: EnvironmentId | null }) {
  const environment = useEnvironment(environmentId);
  const access = useFilesystemReadAccess(environmentId);
  const canRead = environmentId !== null && access.canReadFiles;
  const published = useEnvironmentQuery(
    canRead
      ? projectEnvironment.readFile({
          environmentId,
          input: {
            cwd: "~/",
            relativePath: `${BOARD_DIRECTORY}/board-view.json`,
            allowMissing: true,
          },
        })
      : null,
  );
  const file = published.data;
  const view =
    file && file.exists !== false && !file.truncated
      ? Option.getOrNull(decodeView(file.contents))
      : null;
  const panelRef = environmentId === null ? undefined : boardPanelRef(environmentId);
  const hostMismatch = view?.host != null && view.host.environment !== environmentId;
  const needsFallback =
    canRead && view === null && (file !== null || published.error !== null || !published.isPending);
  const markdown = useEnvironmentQuery(
    needsFallback
      ? projectEnvironment.readFile({
          environmentId,
          input: { cwd: "~/", relativePath: `${BOARD_DIRECTORY}/board.md`, allowMissing: true },
        })
      : null,
  );
  const hasMarkdown =
    markdown.data !== null && markdown.data.exists !== false && !markdown.data.truncated;
  const nativeUnreadable = file !== null && file.exists !== false && view === null;
  const initialLoading =
    access.isPending ||
    (published.isPending && file === null && published.error === null) ||
    (markdown.isPending && markdown.data === null && markdown.error === null);
  const loading = access.isPending || published.isPending || markdown.isPending;
  const reload = () => {
    if (!published.isPending) published.refresh();
    if (needsFallback && !markdown.isPending) markdown.refresh();
  };
  useLiveRefresh(canRead && !loading ? reload : null, {
    enabled: canRead,
    key: `board-${environmentId}`,
    intervalMs: 10_000,
    refreshWhileIdle: true,
  });

  const refresh = useBoardRefresh({
    environmentId: canRead && !hostMismatch ? environmentId : null,
    view,
    reload,
  });

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="justify-between border-b">
        <div className="flex min-w-0 items-baseline gap-2">
          <h1 className="shrink-0 font-semibold">
            <T>Chief Board</T>
          </h1>
          {environment && (
            <span className="truncate text-xs text-muted-foreground">{environment.label}</span>
          )}
        </div>
        {canRead &&
          (refresh?.button ?? (
            <Button
              size="sm"
              variant="ghost"
              className="[-webkit-app-region:no-drag]"
              onClick={reload}
              disabled={loading}
            >
              <T>Reload</T>
            </Button>
          ))}
      </WorkspacePageHeader>
      {refresh?.status && (
        <BoardMessage>
          {refresh.status}
          {refresh.failedSources.length > 0 && (
            <span className="block">{refresh.failedSources.join(", ")}</span>
          )}
        </BoardMessage>
      )}
      {canRead && published.error !== null && (
        <BoardMessage role="alert">{published.error}</BoardMessage>
      )}
      {needsFallback && markdown.error !== null && (
        <BoardMessage role="alert">{markdown.error}</BoardMessage>
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
        {canRead && view !== null && !hostMismatch && panelRef ? (
          <BoardPanel key={environmentId} view={view} panelRef={panelRef} />
        ) : (
          <div
            key={environmentId}
            className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain"
          >
            {environmentId === null ? (
              <BoardMessage>
                <T>Connect to the environment that has the Board.</T>
              </BoardMessage>
            ) : initialLoading ? (
              <BoardMessage>
                <T>Loading Board…</T>
              </BoardMessage>
            ) : !canRead ? (
              <BoardMessage>
                {access.error ?? <T>This connection cannot read host files.</T>}
              </BoardMessage>
            ) : hostMismatch ? (
              <BoardMessage>
                <T>This Board was published for a different environment.</T>
              </BoardMessage>
            ) : (
              <>
                {nativeUnreadable && published.error === null && (
                  <BoardMessage>
                    <T>The published Board view could not be read.</T>
                  </BoardMessage>
                )}
                {hasMarkdown ? (
                  <div className="px-4 py-3">
                    <ChatMarkdown
                      text={markdown.data.contents}
                      cwd={undefined}
                      environmentId={environmentId}
                      linkPreviewRef={panelRef}
                      pullRequestPanelRef={panelRef}
                    />
                  </div>
                ) : (
                  markdown.error === null && (
                    <BoardMessage>
                      <T>The Board could not be read on this environment.</T>
                    </BoardMessage>
                  )
                )}
              </>
            )}
          </div>
        )}
        {canRead && panelRef && !hostMismatch && (view !== null || hasMarkdown) ? (
          <BoardLinkPanel panelRef={panelRef} />
        ) : null}
      </div>
    </SidebarInset>
  );
}

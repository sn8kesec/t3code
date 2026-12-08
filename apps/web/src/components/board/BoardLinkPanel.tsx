import {
  AuthPreviewOperateScope,
  ProjectId,
  type EnvironmentId,
  type IssueTrackerKind,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { lazy, Suspense, useState, type ComponentProps } from "react";

import { isElectron } from "~/env";
import { readThreadPreviewState } from "~/previewStateStore";
import {
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { useEnvironmentScope } from "~/state/session";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

import { closePreviewSession } from "../preview/closePreviewSession";
import { PullRequestMarkdownPanelContext } from "../pullRequest/PullRequestMarkdown";
import { Button } from "../ui/button";

const PreviewPanel = lazy(() =>
  import("../preview/PreviewPanel").then(({ PreviewPanel }) => ({ default: PreviewPanel })),
);
const PullRequestDetailPanel = lazy(() =>
  import("../pullRequest/PullRequestDetailPanel").then(({ PullRequestDetailPanel }) => ({
    default: PullRequestDetailPanel,
  })),
);
const IssueDetailPanel = lazy(() =>
  import("../issue/IssueDetailPanel").then(({ IssueDetailPanel }) => ({
    default: IssueDetailPanel,
  })),
);

const noThreadShortcuts = () => ({
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: !isElectron,
  isDesktop: isElectron,
});

export function BoardLinkPanel({ panelRef }: { panelRef: ScopedThreadRef }) {
  const gt = useGT();
  const surface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, panelRef),
  );
  const closePreview = useAtomCommand(previewEnvironment.close, "preview close");
  const canOperatePreview = useEnvironmentScope(panelRef.environmentId, AuthPreviewOperateScope);
  const [closing, setClosing] = useState(false);
  if (!surface) return null;
  const close = async () => {
    const store = useRightPanelStore.getState();
    const { surfaces } = selectThreadRightPanelState(store.byThreadKey, panelRef);
    const { sessions } = readThreadPreviewState(panelRef);
    setClosing(true);
    try {
      if (canOperatePreview) {
        await Promise.all(
          surfaces.flatMap((entry) =>
            entry.kind === "preview" && entry.resourceId
              ? [
                  closePreviewSession({
                    closePreview,
                    threadRef: panelRef,
                    tabId: entry.resourceId,
                    snapshot: sessions[entry.resourceId] ?? null,
                  }),
                ]
              : [],
          ),
        );
      }
      store.closeSurfaces(
        panelRef,
        surfaces.map((entry) => entry.id),
      );
    } finally {
      setClosing(false);
    }
  };
  const environmentId =
    surface.kind === "pull-request" || surface.kind === "issue"
      ? ((surface.environmentId as EnvironmentId | undefined) ?? panelRef.environmentId)
      : panelRef.environmentId;
  const selectPullRequest: ComponentProps<typeof PullRequestDetailPanel>["onSelectPullRequest"] = ({
    projectId,
    repository,
    number,
    host,
  }) =>
    useRightPanelStore.getState().openPullRequest(panelRef, {
      environmentId,
      projectId,
      repository,
      number,
      ...(host ? { host } : {}),
    });
  return (
    <aside className="flex h-1/2 min-h-0 min-w-0 flex-col border-t lg:h-full lg:w-1/2 lg:border-t-0 lg:border-l">
      <div className="flex shrink-0 justify-end border-b p-1">
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={closing}
          onClick={() => void close()}
          aria-label={gt("Close panel")}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      <PullRequestMarkdownPanelContext value={panelRef}>
        <Suspense fallback={null}>
          {surface.kind === "preview" ? (
            <PreviewPanel mode="embedded" threadRef={panelRef} tabId={surface.resourceId} visible />
          ) : surface.kind === "pull-request" ? (
            <PullRequestDetailPanel
              key={surface.id}
              environmentId={environmentId}
              reference={{
                projectId: ProjectId.make(surface.projectId),
                repository: surface.repository,
                number: surface.number,
                ...(surface.host ? { host: surface.host } : {}),
              }}
              shortcutsEnabled={false}
              getShortcutContext={noThreadShortcuts}
              initialTab={surface.detailTab ?? "summary"}
              revealUrl={surface.revealUrl}
              onRevealSettled={(url) =>
                useRightPanelStore.getState().settlePullRequestReveal(panelRef, surface.id, url)
              }
              onTabChange={(tab) =>
                useRightPanelStore.getState().setPullRequestDetailTab(panelRef, surface.id, tab)
              }
              onSelectPullRequest={selectPullRequest}
            />
          ) : surface.kind === "issue" ? (
            <IssueDetailPanel
              key={surface.id}
              environmentId={environmentId}
              reference={{
                projectId: ProjectId.make(surface.projectId),
                tracker: surface.tracker as IssueTrackerKind,
                ...(surface.host ? { host: surface.host } : {}),
                scope: surface.scope,
                key: surface.key,
              }}
              onSelectPullRequest={selectPullRequest}
              onSelectIssue={({ host, ...reference }) =>
                useRightPanelStore
                  .getState()
                  .openIssue(panelRef, { ...reference, environmentId, ...(host ? { host } : {}) })
              }
            />
          ) : null}
        </Suspense>
      </PullRequestMarkdownPanelContext>
    </aside>
  );
}

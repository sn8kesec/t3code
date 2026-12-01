import { BoardPublishedView } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T } from "gt-react";
import type { ReactNode } from "react";

import { usePrimaryEnvironmentId } from "~/state/environments";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";

import ChatMarkdown from "../ChatMarkdown";
import { SidebarInset } from "../ui/sidebar";
import { BoardPanel } from "./BoardPanel";

const BOARD_DIRECTORY = "~/.local/share/chief/board";
const decodeView = Schema.decodeUnknownOption(Schema.fromJsonString(BoardPublishedView));

function BoardMessage({ children }: { children: ReactNode }) {
  return <p className="p-4 text-sm text-muted-foreground">{children}</p>;
}

export function BoardPage() {
  const environmentId = usePrimaryEnvironmentId();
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
  const publishedView =
    published.data?.exists !== false && !published.data?.truncated && published.data?.contents
      ? Option.getOrNull(decodeView(published.data.contents))
      : null;
  const view =
    publishedView?.host == null || publishedView.host.environment === environmentId
      ? publishedView
      : null;

  const markdown = useEnvironmentQuery(
    canRead && !published.isPending && view === null
      ? projectEnvironment.readFile({
          environmentId,
          input: { cwd: "~/", relativePath: `${BOARD_DIRECTORY}/board.md`, allowMissing: true },
        })
      : null,
  );
  const hasMarkdown =
    markdown.data !== null && markdown.data.exists !== false && !markdown.data.truncated;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      {canRead && view !== null ? (
        <BoardPanel view={view} />
      ) : (
        <article className="flex min-h-0 flex-1 flex-col">
          <h1 className="border-b border-border px-4 py-3 text-base font-semibold">
            <T>Chief Board</T>
          </h1>
          {environmentId === null ? (
            <BoardMessage>
              <T>Connect to the environment that has the Board.</T>
            </BoardMessage>
          ) : access.isPending || published.isPending || markdown.isPending ? (
            <BoardMessage>
              <T>Loading Board…</T>
            </BoardMessage>
          ) : !canRead ? (
            <BoardMessage>
              {access.error ?? <T>This connection cannot read host files.</T>}
            </BoardMessage>
          ) : hasMarkdown ? (
            <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-3">
              <ChatMarkdown
                text={markdown.data.contents}
                cwd={undefined}
                environmentId={environmentId}
              />
            </div>
          ) : (
            <BoardMessage>
              <T>The Board could not be read on this environment.</T>
            </BoardMessage>
          )}
        </article>
      )}
    </SidebarInset>
  );
}

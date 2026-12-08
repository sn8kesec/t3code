import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import type { BoardPublishedView, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";

import { linkedThreadRouteParams } from "~/linkedThreadSurface";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "~/state/environments";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { buildThreadRouteParams } from "~/threadRoutes";

import ChatMarkdown from "../ChatMarkdown";
import { BoardLayout } from "./BoardLayout";

type BoardRow = BoardPublishedView["sections"]["move"][number];

const linkClass = "inline-flex min-w-0 items-baseline gap-1.5 text-foreground/85 hover:underline";

function LeadThreadLink({
  lead,
  viaEnvironmentId,
}: {
  lead: NonNullable<BoardRow["lead"]>;
  viaEnvironmentId: EnvironmentId;
}) {
  const identities = useEnvironmentIdentities();
  const connectedIds = useConnectedEnvironmentIds();
  const connected = lead.environment !== null && connectedIds.includes(lead.environment);
  const via =
    lead.environment !== null && lead.environment !== viaEnvironmentId && !connected
      ? viaEnvironmentId
      : null;
  const links = useLinkedEnvironments(via, lead.environment ?? undefined);

  if (lead.environment === null || lead.thread === null) {
    return (
      <span className="text-muted-foreground">
        {lead.label ?? lead.title} · <T>Thread link unavailable</T>
      </span>
    );
  }
  const ref = { environmentId: lead.environment, threadId: lead.thread };
  const linked =
    resolveLinkedThreadOpen({
      environmentId: lead.environment,
      viaEnvironmentId,
      own: identities.some((environment) => environment.environmentId === lead.environment)
        ? { connected }
        : undefined,
      linked: links.has(lead.environment),
    }) === "linked";
  const content = (
    <>
      <MessagesSquareIcon aria-hidden="true" className="size-3.5 shrink-0 self-center" />
      <span>{lead.label ?? lead.title}</span>
    </>
  );
  if (linked) {
    return (
      <Link
        to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
        params={linkedThreadRouteParams({ viaEnvironmentId, ...ref })}
        preload={false}
        className={linkClass}
      >
        {content}
      </Link>
    );
  }
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      preload={false}
      className={linkClass}
    >
      {content}
    </Link>
  );
}

function RowContent({ row, panelRef }: { row: BoardRow; panelRef: ScopedThreadRef }) {
  const gt = useGT();
  const actorLabels = {
    you: gt("You"),
    lead: gt("Lead"),
    chief: gt("Chief"),
    ci: gt("CI"),
    pr: gt("Pull request"),
    none: null,
  };
  const actor = actorLabels[row.who_acts_next];
  const prUrl = row.pr ? `https://github.com/${row.pr.repository}/pull/${row.pr.number}` : null;
  const noteOccurrences = new Map<string, number>();

  return (
    <div className="space-y-1.5 wrap-anywhere">
      <h3 className="text-sm leading-snug font-medium text-foreground">
        {row.title ?? row.decision}
      </h3>
      {row.reason && row.reason !== row.blocker?.text && (
        <p className="text-sm leading-snug text-muted-foreground">{row.reason}</p>
      )}
      {row.blocker && (
        <div className="space-y-0.5 border-l border-border pl-2.5 text-xs leading-relaxed">
          <p className="text-foreground/85">{row.blocker.text}</p>
          {row.blocker.ends_when && (
            <p className="text-muted-foreground">{row.blocker.ends_when}</p>
          )}
        </div>
      )}
      {row.notes.map((note) => {
        const occurrence = noteOccurrences.get(note) ?? 0;
        noteOccurrences.set(note, occurrence + 1);
        return (
          <p
            className="text-xs leading-relaxed text-muted-foreground"
            key={JSON.stringify([note, occurrence])}
          >
            {note}
          </p>
        );
      })}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {actor !== null && <span>{gt("Next up: {actor}", { actor })}</span>}
        {row.lead && <LeadThreadLink lead={row.lead} viaEnvironmentId={panelRef.environmentId} />}
        {row.pr && prUrl && (
          <ChatMarkdown
            inline
            className="w-auto"
            text={`[${row.pr.repository}#${row.pr.number}](${prUrl})`}
            cwd={undefined}
            environmentId={panelRef.environmentId}
            linkPreviewRef={panelRef}
            pullRequestPanelRef={panelRef}
          />
        )}
        {row.stack.length > 0 && (
          <span>
            {gt(
              "{count, plural, one {{count} dependent pull request} other {{count} dependent pull requests}}",
              { count: row.stack.length },
            )}
          </span>
        )}
        {row.stale.length > 0 && (
          <span>
            <T>Source data is stale</T>
          </span>
        )}
      </div>
    </div>
  );
}

export function BoardPanel({
  view,
  panelRef,
}: {
  view: BoardPublishedView;
  panelRef: ScopedThreadRef;
}) {
  return (
    <BoardLayout
      panelRef={panelRef}
      view={view}
      renderRow={(row) => <RowContent row={row} panelRef={panelRef} />}
      renderLead={(lead) => (
        <LeadThreadLink lead={lead} viaEnvironmentId={panelRef.environmentId} />
      )}
    />
  );
}

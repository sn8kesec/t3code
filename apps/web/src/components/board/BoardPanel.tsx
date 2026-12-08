import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import type { BoardPublishedView, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { T, useGT, useLocale } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";

import { linkedThreadRouteParams } from "~/linkedThreadSurface";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "~/state/environments";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { buildThreadRouteParams } from "~/threadRoutes";

import ChatMarkdown from "../ChatMarkdown";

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
        {lead.title} · <T>Thread link unavailable</T>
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
      <span>{lead.title}</span>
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
      <h3 className="text-sm leading-snug font-medium text-foreground">{row.decision}</h3>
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
  const gt = useGT();
  const locale = useLocale();
  const dateFormat = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const sections = [
    { key: "move", label: gt("Your move") },
    { key: "stuck", label: gt("Stuck") },
    { key: "working", label: gt("Working") },
    { key: "waiting", label: gt("Waiting") },
    { key: "closed", label: gt("Closed") },
  ] as const;
  const workingIds = new Set(view.sections.working.map((row) => row.id));
  const foldedByParent = new Map<string, BoardRow[]>();
  for (const row of view.sections.waiting) {
    const parent = row.folded_under;
    if (parent === null || !workingIds.has(parent)) continue;
    const children = foldedByParent.get(parent);
    if (children) {
      children.push(row);
    } else {
      foldedByParent.set(parent, [row]);
    }
  }
  const written = DateTime.toDateUtc(view.written);
  return (
    <article className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      <p className="shrink-0 px-4 pt-3 text-xs text-muted-foreground">
        {gt("Updated {date}", { date: dateFormat.format(written) })}
      </p>
      <div className="min-h-0 grow overflow-y-auto overscroll-contain px-4 pb-6" data-board-scroll>
        {sections.map(({ key, label }) => {
          const rows = view.sections[key].filter(
            (row) =>
              key !== "waiting" || row.folded_under === null || !workingIds.has(row.folded_under),
          );
          return (
            <section key={key} aria-label={label} className="mt-5">
              <h2 className="flex items-baseline gap-2 border-b border-border pb-2 text-sm font-semibold">
                {label}{" "}
                <span className="text-xs font-normal text-muted-foreground tabular-nums">
                  {rows.length}
                </span>
              </h2>
              {rows.length === 0 ? (
                <p className="py-2 text-xs text-muted-foreground">
                  <T>No items</T>
                </p>
              ) : (
                <ul className="divide-y divide-border">
                  {rows.map((row) => {
                    const folded = foldedByParent.get(row.id);
                    return (
                      <li key={row.id} data-board-row-id={row.id} className="py-3">
                        <RowContent row={row} panelRef={panelRef} />
                        {folded && (
                          <details className="mt-2 text-xs text-muted-foreground">
                            <summary className="cursor-pointer">
                              {gt(
                                "{count, plural, one {{count} related item} other {{count} related items}}",
                                {
                                  count: folded.length,
                                },
                              )}
                            </summary>
                            <ul className="mt-1 divide-y divide-border border-l border-border pl-3">
                              {folded.map((child) => (
                                <li key={child.id} data-board-row-id={child.id} className="py-2">
                                  <RowContent row={child} panelRef={panelRef} />
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })}
        {view.hidden.length > 0 && (
          <section className="mt-5 border-t border-border pt-3">
            <h2 className="mb-2 text-sm font-semibold">
              <T>Snoozed</T>
            </h2>
            <ul className="space-y-1 text-xs text-muted-foreground">
              {view.hidden.map(({ lead, until, rows }, index) => (
                <li
                  key={`snoozed-${lead.environment}-${lead.thread}-${rows[0] ?? index}`}
                  className="flex flex-wrap gap-x-2 wrap-anywhere"
                >
                  <LeadThreadLink lead={lead} viaEnvironmentId={panelRef.environmentId} />
                  <span>
                    {gt("Until {date}", { date: dateFormat.format(DateTime.toDateUtc(until)) })}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </article>
  );
}

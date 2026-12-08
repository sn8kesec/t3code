import type { BoardPublishedView, ScopedThreadRef } from "@t3tools/contracts";
import { isAbsolutePath, isNetworkPath } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { T, useGT, useLocale } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";

import { useOpenInPreferredEditor } from "~/editorPreferences";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useClientSettings } from "~/hooks/useSettings";
import { useEnvironmentThreadRefs } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { formatDateTimeTimestamp } from "~/timestampFormat";

import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  boardAskIdentity,
  boardPullRequestKey,
  boardQueues,
  boardStackReferences,
  type BoardRow,
} from "./boardQueues";

const tabs = ["inbox", "merges", "projects"] as const;
type BoardTab = (typeof tabs)[number];

const seenSchema = Schema.Record(Schema.String, Schema.String);
const emptySeen: Readonly<Record<string, string>> = {};

function projectLeadRef(
  project: NonNullable<BoardPublishedView["projects"]>[number],
  view: BoardPublishedView,
  local: ReadonlyArray<ScopedThreadRef>,
): ScopedThreadRef | null {
  const threadId = project.lead?.thread;
  if (!threadId) return null;
  const published = [
    ...Object.values(view.sections)
      .flat()
      .filter((row) => row.project?.id === project.id)
      .map((row) => row.lead),
    ...view.hidden
      .filter(
        ({ lead, rows, items }) =>
          rows.some((rowId) => project.prs.includes(rowId)) ||
          (lead.environment !== null &&
            items?.some(
              (item) =>
                item.id === `thread:${lead.environment}:${threadId}` &&
                item.project?.id === project.id,
            )),
      )
      .map(({ lead }) => lead),
  ];
  const environments = new Set(
    published.flatMap((lead) =>
      lead?.thread === threadId && lead.environment ? [lead.environment] : [],
    ),
  );
  const [environmentId] = environments;
  if (environments.size === 1 && environmentId) return { environmentId, threadId };
  const matches = local.filter((ref) => ref.threadId === threadId);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function BoardEvidence({
  row,
  view,
  panelRef,
}: {
  row: BoardRow;
  view: BoardPublishedView;
  panelRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const readiness = row.pr ? view.readiness?.[boardPullRequestKey(row.pr)] : undefined;
  const checks = readiness?.inputs?.checks;
  const evidence = [
    checks?.failing.length
      ? gt("Failing checks: {names}", { names: checks.failing.join(", ") })
      : null,
    checks?.running.length
      ? gt("Running checks: {names}", { names: checks.running.join(", ") })
      : null,
    checks?.stale.length ? gt("Stale checks: {names}", { names: checks.stale.join(", ") }) : null,
    readiness?.inputs?.draft ? gt("Draft pull request") : null,
    readiness?.gaps.length
      ? gt("Readiness gaps: {gaps}", { gaps: readiness.gaps.join(", ") })
      : null,
    row.review?.after.length
      ? gt("Commits after review: {count}", { count: row.review.after.length })
      : null,
  ].filter((entry) => entry !== null);
  const others = boardStackReferences(row);
  return (
    <>
      {evidence.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label={gt("Pull request evidence")}>
          {evidence.map((entry) => (
            <li
              key={entry}
              className="rounded border border-border px-2 py-1 text-xs text-muted-foreground"
            >
              {entry}
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 && (
        <ul className="flex flex-wrap gap-2 text-xs" aria-label={gt("Stack members")}>
          {others.map((key) => {
            const member = view.readiness?.[key];
            const match = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(key);
            const markdown = match
              ? `[${key}](https://github.com/${match[1]}/pull/${match[2]})`
              : null;
            return (
              <li key={key} className="text-muted-foreground">
                {markdown ? (
                  <ChatMarkdown
                    inline
                    className="w-auto"
                    text={markdown}
                    cwd={undefined}
                    environmentId={panelRef.environmentId}
                    linkPreviewRef={panelRef}
                    pullRequestPanelRef={panelRef}
                  />
                ) : (
                  key
                )}
                {member?.gaps.length ? ` · ${member.gaps.join(", ")}` : null}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

function BoardSection({
  title,
  count,
  collapsed = false,
  children,
}: {
  title: string;
  count: number;
  collapsed?: boolean;
  children: ReactNode;
}) {
  const heading = (
    <>
      {title}
      <span className="text-xs font-normal text-muted-foreground tabular-nums">{count}</span>
    </>
  );
  if (collapsed) {
    return (
      <details className="group border-b border-border">
        <summary className="flex cursor-pointer items-center gap-2 py-3 text-sm font-medium">
          <ChevronRightIcon aria-hidden className="size-3.5 group-open:rotate-90" />
          {heading}
        </summary>
        <div className="pb-3">{children}</div>
      </details>
    );
  }
  return (
    <section aria-label={title} className="space-y-2 py-3">
      <h2 className="flex items-center gap-2 text-sm font-semibold">{heading}</h2>
      {children}
    </section>
  );
}

export function BoardLayout({
  panelRef,
  view,
  renderRow,
  renderLead,
}: {
  panelRef: ScopedThreadRef;
  view: BoardPublishedView;
  renderRow: (row: BoardRow) => ReactNode;
  renderLead: (lead: NonNullable<BoardRow["lead"]>) => ReactNode;
}) {
  const { environmentId } = panelRef;
  const gt = useGT();
  const locale = useLocale();
  const id = useId();
  const [tab, setTab] = useState<BoardTab>("inbox");
  const [search, setSearch] = useState("");
  const [selection, setSelection] = useState<string | null>(null);
  const [milestoneError, setMilestoneError] = useState(false);
  const tabButtons = useRef<Partial<Record<BoardTab, HTMLButtonElement>>>({});
  const scroll = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useLocalStorage(
    `chief-board-seen:${JSON.stringify([environmentId, view.lineage])}`,
    emptySeen,
    seenSchema,
  );
  const [lastVisit] = useState(seen);
  const environment = useEnvironment(environmentId);
  const openMilestone = useOpenInPreferredEditor(
    environmentId,
    environment?.serverConfig?.availableEditors ?? [],
  );
  const localRefs = useEnvironmentThreadRefs(tab === "projects" ? environmentId : null);
  const queues = boardQueues(view);
  const query = search.trim().toLocaleLowerCase(locale);
  const shown = tab === "inbox" && query.length === 0 ? queues.inbox : [];
  const known = new Set([
    ...Object.values(view.sections)
      .flat()
      .map(({ id }) => id),
    ...queues.hidden,
  ]);
  const nextSeen = JSON.stringify({
    ...Object.fromEntries(Object.entries(seen).filter(([rowId]) => known.has(rowId))),
    ...Object.fromEntries(shown.map((row) => [row.id, boardAskIdentity(row)])),
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- local storage records what this visit showed, so the next visit marks only newer asks
  useEffect(() => {
    if (nextSeen !== JSON.stringify(seen)) setSeen(JSON.parse(nextSeen));
  }, [nextSeen, seen, setSeen]);
  const projects = (view.projects ?? []).filter(({ name }) =>
    name.toLocaleLowerCase(locale).includes(query),
  );
  const labels = {
    inbox: gt("Inbox"),
    merges: gt("Pending merges"),
    projects: gt("Projects"),
  };
  const matching = (rows: ReadonlyArray<BoardRow>) =>
    query.length === 0
      ? rows
      : rows.filter((row) =>
          [
            row.title,
            row.decision,
            row.reason,
            row.ask?.text,
            row.pr?.title,
            row.pr?.repository,
            row.project?.name,
            row.lead?.title,
          ].some((value) => value?.toLocaleLowerCase(locale).includes(query)),
        );

  const labelsWithCount = {
    inbox: matching(queues.inbox).length,
    merges: matching(queues.merges).length + matching(queues.waitingForMerge).length,
    projects: projects.length,
  };
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const formatDate = (date: DateTime.Utc) =>
    formatDateTimeTimestamp(DateTime.formatIso(date), timestampFormat);
  const selectTab = (next: BoardTab) => {
    setTab(next);
    if (scroll.current) scroll.current.scrollTop = 0;
  };
  const moveTab = (event: KeyboardEvent<HTMLButtonElement>, current: BoardTab) => {
    const index = tabs.indexOf(current);
    const nextIndex =
      event.key === "ArrowRight"
        ? (index + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (index + tabs.length - 1) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : -1;
    const next = tabs[nextIndex];
    if (!next) return;
    event.preventDefault();
    selectTab(next);
    tabButtons.current[next]?.focus();
  };
  const list = (rows: ReadonlyArray<BoardRow>, cards = false) => {
    const visible = matching(rows);
    if (visible.length === 0) {
      return (
        <p className="py-2 text-xs text-muted-foreground">
          <T>No items</T>
        </p>
      );
    }
    return (
      <ul className={cards ? "space-y-2" : "divide-y divide-border"}>
        {visible.map((row) => {
          const selected = selection === row.id;
          const fresh = tab === "inbox" && cards && lastVisit[row.id] !== boardAskIdentity(row);
          return (
            <li
              key={row.id}
              data-board-row-id={row.id}
              className={
                cards ? "space-y-2 rounded-lg border border-border px-3 py-2.5" : "space-y-2 py-2"
              }
            >
              {cards && (
                <div className="flex flex-wrap items-baseline gap-2 text-xs text-muted-foreground">
                  {fresh && (
                    <span
                      role="img"
                      aria-label={gt("New inbox item")}
                      className="size-2 rounded-full bg-primary"
                    />
                  )}
                  {row.project?.id && <span>{row.project.name}</span>}
                  {row.title && row.title !== row.decision && <span>{row.decision}</span>}
                </div>
              )}
              {renderRow(row)}
              {row.ask?.text && row.ask.text !== row.reason && (
                <p className="text-sm text-muted-foreground">{row.ask.text}</p>
              )}
              {tab === "merges" && <BoardEvidence row={row} view={view} panelRef={panelRef} />}
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={selected}
                onClick={() => setSelection(selected ? null : row.id)}
              >
                {selected ? gt("Hide details") : gt("Details")}
              </Button>
              {selected && (
                <div className="space-y-1.5 border-s border-border ps-3 text-xs text-muted-foreground">
                  {row.reported?.note &&
                    row.reported.note !== row.ask?.text &&
                    row.reported.note !== row.reason && <p>{row.reported.note}</p>}
                  {row.since && (
                    <p>
                      {gt("Waiting since {date}", {
                        date: formatDate(row.since),
                      })}
                    </p>
                  )}
                  {tab !== "merges" && <BoardEvidence row={row} view={view} panelRef={panelRef} />}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    );
  };
  const projectStates: Readonly<Record<string, string>> = {
    needs_you: gt("Awaiting input"),
    snoozed: gt("Snoozed"),
    stuck: gt("Stuck"),
    working: gt("Working"),
    waiting: gt("Waiting"),
    idle: gt("Idle"),
  };
  return (
    <article className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
        <div role="tablist" aria-label={gt("Board views")} className="flex flex-wrap gap-1">
          {tabs.map((item) => (
            <Button
              key={item}
              ref={(node) => {
                if (node) tabButtons.current[item] = node;
              }}
              id={`${id}-${item}`}
              role="tab"
              aria-selected={tab === item}
              aria-controls={`${id}-panel`}
              tabIndex={tab === item ? 0 : -1}
              size="sm"
              variant={tab === item ? "secondary" : "ghost"}
              onClick={() => selectTab(item)}
              onKeyDown={(event) => moveTab(event, item)}
            >
              {labels[item]} <span className="text-xs tabular-nums">{labelsWithCount[item]}</span>
            </Button>
          ))}
        </div>
        <div className="w-full sm:ms-auto sm:w-44">
          <Input
            type="search"
            aria-label={gt("Search Board")}
            placeholder={gt("Search Board")}
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
        </div>
      </div>
      <div className="shrink-0 space-y-1 px-4 pt-3 text-xs text-muted-foreground">
        <p>{gt("Published {date}", { date: formatDate(view.written) })}</p>
        {view.sources.length > 0 && (
          <details>
            <summary className="w-fit cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-ring">
              <span>
                <T>Source updates</T>
              </span>
              {view.sources.some((source) => source.result === "failed") && (
                <span className="ms-2 text-destructive">
                  <T>Source update failed</T>
                </span>
              )}
            </summary>
            <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto overscroll-contain ps-4">
              {view.sources.map((source) => (
                <li
                  key={`${source.kind}:${source.id}`}
                  className="flex flex-wrap gap-x-2 wrap-anywhere"
                >
                  <span className="font-medium text-foreground">
                    {source.kind === "github"
                      ? source.id
                      : (view.projects?.find((project) => project.id === source.id)?.name ??
                        source.name)}
                  </span>
                  <span>
                    {source.last_success === null
                      ? gt("No successful update yet")
                      : gt("Last successful update {date}", {
                          date: formatDate(source.last_success),
                        })}
                  </span>
                  {source.result === "failed" && (
                    <span className="text-destructive">
                      <T>Source update failed</T>
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <div
        ref={scroll}
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-${tab}`}
        tabIndex={0}
        className="min-h-0 grow overflow-y-auto overscroll-contain px-4 pb-6"
        data-board-scroll
      >
        {tab === "inbox" && (
          <>
            <BoardSection title={gt("Awaiting your input")} count={matching(queues.inbox).length}>
              {list(queues.inbox, true)}
            </BoardSection>
            <BoardSection title={gt("Stuck")} count={matching(queues.stuck).length} collapsed>
              {list(queues.stuck)}
            </BoardSection>
            <BoardSection title={gt("Working")} count={matching(queues.working).length} collapsed>
              {list(queues.working)}
            </BoardSection>
            <BoardSection
              title={gt("Waiting")}
              count={matching(queues.waitingForLead).length}
              collapsed
            >
              {list(queues.waitingForLead)}
            </BoardSection>
            <BoardSection title={gt("Closed")} count={matching(queues.closed).length} collapsed>
              {list(queues.closed)}
            </BoardSection>
            {view.hidden.length > 0 && (
              <BoardSection title={gt("Snoozed")} count={view.hidden.length} collapsed>
                <ul className="space-y-1 text-xs text-muted-foreground">
                  {view.hidden.map(({ lead, until, rows }, index) => (
                    <li
                      key={`snoozed-${lead.environment}-${lead.thread}-${rows[0] ?? index}`}
                      className="flex flex-wrap gap-x-2 wrap-anywhere"
                    >
                      {renderLead(lead)}
                      <span>{gt("Until {date}", { date: formatDate(until) })}</span>
                    </li>
                  ))}
                </ul>
              </BoardSection>
            )}
          </>
        )}
        {tab === "merges" && (
          <>
            <BoardSection title={gt("Merge queue")} count={matching(queues.merges).length}>
              {list(queues.merges, true)}
            </BoardSection>
            <BoardSection
              title={gt("Waiting before merge")}
              count={matching(queues.waitingForMerge).length}
              collapsed
            >
              {list(queues.waitingForMerge)}
            </BoardSection>
          </>
        )}
        {tab === "projects" && (
          <>
            {projects.length === 0 ? (
              <p className="py-3 text-xs text-muted-foreground">
                <T>No items</T>
              </p>
            ) : (
              <ul className="grid gap-2 py-3 sm:grid-cols-2 xl:grid-cols-3">
                {projects.map((project) => {
                  const lead = projectLeadRef(project, view, localRefs);
                  const leadLabel = project.lead?.label ?? project.lead?.title;
                  const prs = project.prs.filter((prId) => !queues.hidden.has(prId));
                  const milestone = project.milestone
                    ? (view.milestones?.find(({ path }) => path === project.milestone)?.label ??
                      project.milestone.split(/[\\/]/).at(-1))
                    : null;
                  return (
                    <li
                      key={project.id}
                      className="min-w-0 space-y-2 rounded-lg border border-border p-3 wrap-anywhere"
                    >
                      <div className="flex flex-wrap items-baseline gap-2">
                        <h2 className="text-sm font-semibold">{project.name}</h2>
                        {projectStates[project.state] && (
                          <span className="text-xs text-muted-foreground">
                            {projectStates[project.state]}
                          </span>
                        )}
                      </div>
                      {lead && leadLabel
                        ? renderLead({
                            title: leadLabel,
                            environment: lead.environmentId,
                            thread: lead.threadId,
                            external: lead.environmentId !== environmentId,
                          })
                        : leadLabel && <p className="text-sm text-muted-foreground">{leadLabel}</p>}
                      {project.last_message && (
                        <p className="line-clamp-3 text-xs text-muted-foreground">
                          {project.last_message}
                        </p>
                      )}
                      {milestone && (
                        <p className="text-xs text-muted-foreground">
                          {gt("Milestone: {name}", { name: milestone })}
                        </p>
                      )}
                      {prs.length > 0 && (
                        <ul
                          aria-label={gt("Pull requests: {count}", { count: prs.length })}
                          className="space-y-0.5 text-xs text-muted-foreground"
                        >
                          {prs.map((prId) => {
                            const key = prId.replace(/^pr:/, "");
                            const match = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(key);
                            const markdown = match
                              ? `[${key}](https://github.com/${match[1]}/pull/${match[2]})`
                              : null;
                            return (
                              <li key={prId}>
                                {markdown ? (
                                  <ChatMarkdown
                                    inline
                                    className="w-auto"
                                    text={markdown}
                                    cwd={undefined}
                                    environmentId={panelRef.environmentId}
                                    linkPreviewRef={panelRef}
                                    pullRequestPanelRef={panelRef}
                                  />
                                ) : (
                                  key
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {view.milestones && view.milestones.length > 0 && (
              <BoardSection title={gt("Milestones")} count={view.milestones.length}>
                <ul className="flex flex-wrap gap-2">
                  {view.milestones.map(({ label, path }) => (
                    <li key={path}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!isAbsolutePath(path) || isNetworkPath(path)}
                        onClick={() =>
                          void openMilestone(path).then((result) =>
                            setMilestoneError(result._tag === "Failure"),
                          )
                        }
                      >
                        {label}
                      </Button>
                    </li>
                  ))}
                </ul>
                {milestoneError && (
                  <p role="alert" className="text-sm text-muted-foreground">
                    <T>Could not open the milestone on this environment.</T>
                  </p>
                )}
              </BoardSection>
            )}
          </>
        )}
      </div>
    </article>
  );
}

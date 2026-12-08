import { RegistryContext } from "@effect/atom-react";
import {
  AuthPreviewOperateScope,
  BoardRefreshError,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ProjectReadFileResult,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import {
  __setClientSettingsForTests,
  getClientSettings,
  persistClientSettingsPatch,
} from "~/hooks/useSettings";
import ChatMarkdown from "../ChatMarkdown";
import { boardPanelRef, selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

import { act, render } from "../../../test/render";

type FileResult = AsyncResult.AsyncResult<ProjectReadFileResult, Error>;

const { files, onRead, onRefresh, openPreview, openPreviewFile, closePreview, projects } =
  vi.hoisted(() => ({
    openPreview: vi.fn(),
    openPreviewFile: vi.fn(),
    closePreview: vi.fn(),
    projects: [] as EnvironmentProject[],
    onRefresh: vi.fn(),
    files: new Map<string, Atom.Atom<FileResult>>(),
    onRead: vi.fn<(environmentId: string, filename: string) => void>(),
  }));

vi.mock(import("~/browser/openFileInPreview"), async (original) => ({
  ...(await original()),
  openUrlInPreview: openPreview,
  openFileInPreview: openPreviewFile,
}));

vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  isPreviewAvailableFor: () => true,
}));

vi.mock(import("~/state/session"), async (original) => {
  const module = await original();
  return {
    ...module,
    readPreparedConnection: ((id) =>
      id === "fixture-mac"
        ? { ...module.readPreparedConnection(id), httpBaseUrl: "https://fixture-mac.example" }
        : module.readPreparedConnection(id)) as typeof module.readPreparedConnection,
    useEnvironmentScope: ((environment, scope) => {
      const granted = module.useEnvironmentScope(environment, scope);
      return scope === AuthPreviewOperateScope || granted;
    }) as typeof module.useEnvironmentScope,
  };
});

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  readProjects: () => projects,
}));

vi.mock(import("../preview/PreviewPanel"), () => ({
  PreviewPanel: ({ tabId }) => <p>Browser preview {tabId}</p>,
}));

vi.mock(import("../pullRequest/PullRequestDetailPanel"), () => ({
  PullRequestDetailPanel: ({ reference, environmentId }) => (
    <p>
      {reference.repository} PR {reference.number} on {environmentId}
    </p>
  ),
}));

vi.mock(import("~/state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: (id) =>
    id === "fixture-mac"
      ? new Map([[EnvironmentId.make("linked-lead-host"), "Linked lead host"]])
      : new Map(),
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => EnvironmentId.make("primary-mac"),
}));

vi.mock(import("~/state/projects"), async (original) => ({
  ...(await original()),
  projectEnvironment: {
    ...(await original()).projectEnvironment,
    readFile: ({
      environmentId,
      input,
    }: {
      environmentId: EnvironmentId;
      input: { relativePath: string };
    }) => files.get(JSON.stringify([environmentId, input.relativePath.split("/").at(-1)]))!,
  },
}));

vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));

const refreshPermission = Atom.make(false);
const boardRefreshAvailable = Atom.make(false);

vi.mock(import("~/state/server"), async (original) => {
  const module = await original();
  return {
    ...module,
    boardRefreshAvailableAtom: () => boardRefreshAvailable,
    environmentServerConfigsAtom: Atom.make(
      new Map([["fixture-mac", { environment: { capabilities: { pullRequests: true } } }]]),
    ) as never,
    serverEnvironment: {
      ...module.serverEnvironment,
      boardRefresh: {
        ...module.serverEnvironment.boardRefresh,
        permissionAtom: () => refreshPermission,
      },
    },
  };
});

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const module = await original();
  return {
    ...module,
    useAtomCommand: ((command, options) =>
      command.label === "environment-data:server:board-refresh"
        ? onRefresh
        : command.label === "environment-data:preview:close"
          ? closePreview
          : module.useAtomCommand(command, options)) as typeof module.useAtomCommand,
  };
});

import { BoardPage } from "./BoardPage";
import sample from "./fixtures/board-view.sample.json";

const environmentId = EnvironmentId.make("fixture-mac");

function file(relativePath: string, contents: string, exists = true) {
  return AsyncResult.success({
    relativePath,
    contents,
    exists,
    byteLength: contents.length,
    truncated: false,
  });
}

function setup(initialView: FileResult, initialMarkdown: FileResult = AsyncResult.initial()) {
  const registry = AtomRegistry.make();
  files.clear();
  onRead.mockClear();
  function fixtureFile(filename: string, initial: FileResult) {
    const state = Atom.make<FileResult>(initial).pipe(Atom.keepAlive);
    const query = Atom.make((get) => {
      onRead(environmentId, filename);
      return get(state);
    }).pipe(Atom.keepAlive);
    files.set(JSON.stringify([environmentId, filename]), query);
    return state;
  }
  const view = fixtureFile("board-view.json", initialView);
  const markdown = fixtureFile("board.md", initialMarkdown);
  return {
    registry,
    view,
    markdown,
    [Symbol.dispose]: () => {
      registry.dispose();
      files.clear();
    },
  };
}

it("shows a failed native reload above the last published Board", async () => {
  const reviewRow = {
    id: "review-export",
    decision: "Review the export",
    reason: "",
    who_acts_next: "you",
    blocker: null,
    lead: null,
    pr: null,
    stack: [],
    folded_under: null,
    notes: ["Check the export", "Check the export"],
    depends_on: [],
    stale: [],
  };
  const native = file(
    "board-view.json",
    JSON.stringify({
      schema: 1,
      lineage: "fixture",
      host: { environment: environmentId },
      generation: 1,
      written: "2026-12-01T18:00:00Z",
      sources: [],
      hidden: [],
      sections: {
        move: [reviewRow],
        stuck: [],
        working: [],
        waiting: [],
        closed: Array.from({ length: 50 }, (_, index) => ({
          ...reviewRow,
          id: "closed-" + index,
          decision: "Closed row " + (index + 1),
          notes: [],
        })),
      },
    }),
  );
  using fixture = setup(native);
  await using screen = await render(
    <RegistryContext.Provider value={fixture.registry}>
      <BoardPage requestedEnvironmentId={environmentId} />
    </RegistryContext.Provider>,
  );
  const heading = screen.getByRole("heading", { name: "Review the export" });
  await expect.element(heading).toBeVisible();
  const scroller = heading.element().closest<HTMLElement>("[data-board-scroll]")!;
  await act(() => {
    scroller.querySelector<HTMLDetailsElement>("details:last-child")!.open = true;
  });
  scroller.scrollTop = 250;
  expect(scroller.scrollTop).toBe(250);

  await act(() =>
    fixture.registry.set(
      fixture.view,
      AsyncResult.fail(new Error("Native read failed"), { previousSuccess: Option.some(native) }),
    ),
  );

  const alert = screen.getByRole("alert");
  expect(screen.container.querySelector("[role=alert]")?.textContent ?? "").toContain(
    "Native read failed",
  );
  await expect.element(heading).toBeVisible();
  const shell = screen.container.querySelector("main")!;
  expect(shell.firstElementChild?.nextElementSibling).toBe(alert.element());
  expect(heading.element().closest("[data-board-scroll]")).toBe(scroller);
  expect(scroller.scrollTop).toBe(250);
  expect(scroller.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    shell.getBoundingClientRect().bottom,
  );
  await expect.element(screen.getByText("Check the export", { exact: true }).nth(1)).toBeVisible();
});

it("preserves Markdown and its scroll position during a reload and reports a failed read", async () => {
  const missing = file("board-view.json", "", false);
  const markdown = file(
    "board.md",
    [
      "# Fixture Board",
      ...Array.from({ length: 100 }, (_, index) => "Fixture row " + (index + 1)),
    ].join("\n\n"),
  );
  using fixture = setup(missing, markdown);
  fixture.registry.set(refreshPermission, true);
  await using screen = await render(
    <RegistryContext.Provider value={fixture.registry}>
      <BoardPage requestedEnvironmentId={environmentId} />
    </RegistryContext.Provider>,
  );
  const heading = screen.getByRole("heading", { name: "Fixture Board" });
  await expect.element(heading).toBeVisible();
  const initialViewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(initialViewport.width, initialViewport.height),
  };
  await page.viewport(900, 540);

  const title = heading.element();
  const scroll = title.closest<HTMLElement>(".overflow-y-auto")!;
  expect(getComputedStyle(scroll).overflowY).toBe("auto");
  expect(scroll.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
  scroll.scrollTop = 250;
  expect(scroll.scrollTop).toBe(250);

  onRead.mockClear();
  await userEvent.click(screen.getByRole("button", { name: "Reload" }));
  expect(onRead.mock.calls).toEqual([
    [environmentId, "board-view.json"],
    [environmentId, "board.md"],
  ]);

  await act(() => {
    fixture.registry.set(fixture.view, AsyncResult.waiting(missing));
    fixture.registry.set(fixture.markdown, AsyncResult.waiting(markdown));
  });

  expect(scroll.contains(title)).toBe(true);
  expect(scroll.isConnected).toBe(true);
  expect(scroll.scrollTop).toBe(250);

  await act(() => {
    fixture.registry.set(fixture.view, missing);
    fixture.registry.set(
      fixture.markdown,
      AsyncResult.fail(new Error("Markdown read failed"), {
        previousSuccess: Option.some(markdown),
      }),
    );
  });

  const alert = screen.getByRole("alert");
  await expect.element(alert).toHaveTextContent("Markdown read failed");
  expect(heading.element().closest(".overflow-y-auto")).toBe(scroll);
  expect(scroll.scrollTop).toBe(250);
});

it.each(["job_unavailable", "invalid_response"] as const)(
  "tracks an acknowledged job after %s on the selected host",
  async (reason) => {
    const publication = (generation: number, decision: string) =>
      file(
        "board-view.json",
        JSON.stringify({
          schema: 1,
          lineage: "fixture",
          host: { environment: environmentId },
          generation,
          written: "2026-12-01T18:00:00Z",
          sources: [],
          hidden: [],
          sections: {
            move: [
              {
                id: "review-export",
                decision,
                reason: "",
                who_acts_next: "you",
                blocker: null,
                lead: null,
                pr: null,
                stack: [],
                folded_under: null,
                notes: [],
                depends_on: [],
                stale: [],
              },
            ],
            stuck: [],
            working: [],
            waiting: [],
            closed: [],
          },
        }),
      );
    using fixture = setup(publication(1, "Previous generation"));
    fixture.registry.set(refreshPermission, true);
    fixture.registry.set(boardRefreshAvailable, true);
    onRefresh.mockReset();
    let failStatusOnce = true;
    onRefresh.mockImplementation(async ({ input }) => {
      if (input.op === "status" && failStatusOnce) {
        failStatusOnce = false;
        return { _tag: "Failure", cause: Cause.fail(new BoardRefreshError({ reason })) };
      }
      return {
        _tag: "Success",
        value: {
          schema: 1,
          id: input.id,
          state: input.op === "request" ? "running" : "done",
          lineage: "fixture",
          generation: input.op === "request" ? null : 2,
          sources: [],
        },
      };
    });
    await using screen = await render(
      <RegistryContext.Provider value={fixture.registry}>
        <BoardPage requestedEnvironmentId={environmentId} />
      </RegistryContext.Provider>,
    );

    await expect
      .element(screen.getByRole("heading", { name: "Previous generation" }))
      .toBeVisible();
    const button = screen.getByRole("button", { name: "Refresh", exact: true });
    await button.click();
    await expect.element(button).toBeDisabled();
    await expect.element(screen.getByText("Refreshing Board…")).toBeVisible();
    if (reason === "invalid_response") {
      await expect.element(screen.getByText("Board refresh failed. Try again.")).toBeVisible();
      expect(onRefresh).toHaveBeenCalledTimes(2);
      await button.click();
    }
    await expect
      .element(screen.getByText("Loading refreshed Board…"), { timeout: 5_000 })
      .toBeVisible();
    expect(onRefresh.mock.calls.map(([call]) => call)).toEqual([
      { environmentId, input: { id: expect.any(String), op: "request" } },
      { environmentId, input: { id: onRefresh.mock.calls[0]![0].input.id, op: "status" } },
      { environmentId, input: { id: onRefresh.mock.calls[0]![0].input.id, op: "status" } },
    ]);
    await act(() => fixture.registry.set(fixture.view, publication(2, "New generation")));
    await expect.element(screen.getByRole("heading", { name: "New generation" })).toBeVisible();
    await expect.element(screen.getByText("Board refreshed", { exact: true })).toBeVisible();
    await expect.element(button).toBeEnabled();
  },
);

const linkRepository = "example/repository";
const boardPullRequestUrl = `https://github.com/${linkRepository}/pull/17`;

function linkPublication() {
  return file(
    "board-view.json",
    JSON.stringify({
      schema: 1,
      lineage: "fixture",
      host: { environment: environmentId },
      generation: 1,
      written: "2026-12-01T18:00:00Z",
      sources: [],
      hidden: [
        {
          lead: {
            title: "Snoozed Lead",
            environment: "linked-lead-host",
            thread: "snoozed",
            external: false,
          },
          until: "2026-12-02T18:00:00Z",
          rows: ["snoozed"],
        },
      ],
      sections: {
        move: [
          {
            id: "link",
            decision: "Review",
            reason: "",
            who_acts_next: "you",
            blocker: null,
            lead: {
              title: "Example Lead",
              environment: "linked-lead-host",
              thread: "lead",
              external: false,
            },
            pr: { repository: linkRepository, number: 17, title: "Fix", head: null },
            stack: [],
            folded_under: null,
            notes: [],
            depends_on: [],
            stale: [],
          },
        ],
        stuck: [],
        working: [],
        waiting: [],
        closed: [],
      },
    }),
  );
}

it.each(["native", "markdown"] as const)(
  "routes %s Board PR clicks like chat using the linked environment",
  async (format) => {
    const href = boardPullRequestUrl;
    using fixture =
      format === "native"
        ? setup(linkPublication())
        : setup(
            file("board-view.json", "", false),
            file(
              "board.md",
              `[Board PR](${href})

[Guide](./guide.md)

[Report](/reports/summary.pdf)`,
            ),
          );
    const settings = getClientSettings();
    __setClientSettingsForTests(settings);
    using _settings = { [Symbol.dispose]: () => __setClientSettingsForTests(settings) };
    const chatRef = { environmentId, threadId: ThreadId.make("chat-fixture") };
    const renderLinks = () => (
      <RegistryContext.Provider value={fixture.registry}>
        <BoardPage requestedEnvironmentId={environmentId} />
        <ChatMarkdown text={`[Chat PR](${href})`} threadRef={chatRef} cwd={undefined} />
      </RegistryContext.Provider>
    );
    await using screen = await render(renderLinks());
    const boardLink = screen.getByRole("link", {
      name: format === "native" ? `${linkRepository}#17` : "Board PR",
    });
    const chatLink = screen.getByRole("link", { name: "Chat PR" });
    await expect.element(boardLink).toHaveAttribute("href", href);
    if (format === "native") {
      await expect
        .element(screen.getByRole("link", { name: "Example Lead" }))
        .toHaveAttribute("href", `/linked/${environmentId}/linked-lead-host/lead`);
      await userEvent.click(screen.getByText(/^Snoozed\s*1$/));
      await expect
        .element(screen.getByRole("link", { name: "Snoozed Lead" }))
        .toHaveAttribute("href", `/linked/${environmentId}/linked-lead-host/snoozed`);
    } else {
      await expect
        .element(screen.getByRole("link", { name: "Guide" }))
        .toHaveAttribute("href", "./guide.md");
      openPreviewFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
      await userEvent.click(screen.getByRole("link", { name: /summary\.pdf/ }));
      expect(openPreviewFile).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: "/reports/summary.pdf",
          workspaceRoot: undefined,
          threadRef: boardPanelRef(environmentId),
        }),
      );
    }
    const browserDefault = vi.fn((event: MouseEvent) => event.preventDefault());
    document.addEventListener("click", browserDefault);
    using _listener = {
      [Symbol.dispose]: () => document.removeEventListener("click", browserDefault),
    };

    for (const preference of ["app", "system"] as const) {
      for (const ctrlKey of [false, true]) {
        await act(() =>
          persistClientSettingsPatch(
            {
              pullRequestLinksOpenInApp: false,
              browserLinkTarget: preference,
            },
            async () => {},
          ),
        );
        for (const [link, ref] of [
          [boardLink, boardPanelRef(environmentId)],
          [chatLink, chatRef],
        ] as const) {
          browserDefault.mockClear();
          openPreview.mockReset().mockResolvedValue(AsyncResult.success(undefined));
          await act(() =>
            link.element().dispatchEvent(
              new MouseEvent("click", {
                button: 0,
                bubbles: true,
                cancelable: true,
                ctrlKey,
              }),
            ),
          );
          if (preference === "app" && !ctrlKey) {
            expect(openPreview).toHaveBeenCalledWith(
              expect.objectContaining({ threadRef: ref, url: href }),
            );
            expect(browserDefault).not.toHaveBeenCalled();
          } else {
            expect(openPreview).not.toHaveBeenCalled();
            expect(browserDefault).toHaveBeenCalledOnce();
          }
        }
      }
    }
  },
);

it("opens a linked PR in the Board panel and lets failed preview closes be retried", async () => {
  using fixture = setup(linkPublication());
  const settings = getClientSettings();
  const panelRef = boardPanelRef(environmentId);
  using _restore = {
    [Symbol.dispose]: () => {
      __setClientSettingsForTests(settings);
      projects.length = 0;
      useRightPanelStore.getState().removeThread(panelRef);
    },
  };
  __setClientSettingsForTests({
    ...settings,
    pullRequestLinksOpenInApp: true,
    browserLinkTarget: "system",
  });
  projects.push({
    id: ProjectId.make("linked-project"),
    environmentId,
    repositoryIdentity: {
      provider: "github",
      displayName: linkRepository,
      canonicalKey: `github.com/${linkRepository}`,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://github.com/${linkRepository}.git`,
      },
    },
  } as EnvironmentProject);
  closePreview
    .mockReset()
    .mockResolvedValueOnce(AsyncResult.success(undefined))
    .mockResolvedValueOnce(AsyncResult.fail(new Error("Preview connection lost")))
    .mockResolvedValueOnce(AsyncResult.success(undefined));

  await using screen = await render(
    <RegistryContext.Provider value={fixture.registry}>
      <BoardPage requestedEnvironmentId={environmentId} />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("link", { name: `${linkRepository}#17` }));
  await expect
    .element(screen.getByText(`${linkRepository} PR 17 on ${environmentId}`))
    .toBeVisible();
  await act(() => {
    const store = useRightPanelStore.getState();
    store.openBrowser(panelRef, "first");
    store.openBrowser(panelRef, "second");
  });
  await expect.element(screen.getByText("Browser preview second")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Close panel" }));
  await expect.element(screen.getByRole("button", { name: "Close panel" })).toBeEnabled();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef).surfaces.map(
      (surface) => surface.id,
    ),
  ).toEqual(["browser:second"]);
  await userEvent.click(screen.getByRole("button", { name: "Close panel" }));
  await expect.element(screen.getByRole("button", { name: "Close panel" })).not.toBeInTheDocument();
  expect(closePreview.mock.calls.map(([call]) => call)).toEqual([
    { environmentId, input: { threadId: panelRef.threadId, tabId: "first" } },
    { environmentId, input: { threadId: panelRef.threadId, tabId: "second" } },
    { environmentId, input: { threadId: panelRef.threadId, tabId: "second" } },
  ]);
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef).surfaces,
  ).toEqual([]);
});

it("routes asks, exposes merge evidence, and keeps a selected row open across publication", async () => {
  const request = sample.sections.move[0]!;
  const merge = sample.sections.move[1]!;
  const snoozedLead = {
    title: "Moss Lead",
    environment: "linked-lead-host",
    thread: "snoozed-moss-lead",
    external: false,
  };
  const publication = (generation: number, since: string) =>
    file(
      "board-view.json",
      JSON.stringify({
        ...sample,
        lineage: "native-layout-acceptance",
        host: { environment: environmentId },
        generation,
        projects: sample.projects.map((project) =>
          project.id === "moss"
            ? { ...project, prs: [], lead: snoozedLead }
            : { ...project, lead: { ...project.lead, thread: "unresolved-board-project-lead" } },
        ),
        hidden: [
          ...sample.hidden,
          ...["other-lead-host", snoozedLead.environment].map((host) => {
            const id = `thread:${host}:${snoozedLead.thread}`;
            return {
              lead: { ...snoozedLead, environment: host },
              until: sample.hidden[0]!.until,
              rows: [id],
              items: [
                {
                  id,
                  project:
                    host === snoozedLead.environment
                      ? { id: "moss", name: "Moss" }
                      : { id: "meadow", name: "Meadow" },
                },
              ],
            };
          }),
        ],
        sections: {
          ...sample.sections,
          move: [
            { ...request, since, lead: null, pr: merge.pr },
            {
              ...merge,
              action: "check_merge",
              lead: null,
              review: {
                sha: "abc123",
                after: [{ sha: "def456", headline: "Update the harvest schedule" }],
              },
            },
          ],
          waiting: sample.sections.waiting.map((row) => ({ ...row, lead: null })),
        },
        readiness: {
          ...sample.readiness,
          "acme/orchard#1": {
            state: "ready",
            gaps: ["checks_failing"],
            inputs: { checks: { failing: ["tests"], running: [], stale: [], passing: 1 } },
          },
        },
      }),
    );
  const seenKey = `chief-board-seen:${JSON.stringify([environmentId, "native-layout-acceptance"])}`;
  localStorage.removeItem(seenKey);
  using fixture = setup(publication(1, "2026-11-30T21:00:00Z"));
  await using screen = await render(
    <RegistryContext.Provider value={fixture.registry}>
      <BoardPage requestedEnvironmentId={environmentId} />
    </RegistryContext.Provider>,
  );
  const inputTab = screen.getByRole("tab", { name: /Inbox/ });
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
  };
  for (const width of [1440, 539, 420]) {
    await page.viewport(width, 800);
    await expect.element(inputTab).toHaveTextContent("Inbox 1");
    const content = screen.getByRole("tabpanel").element();
    expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth + 1);
  }
  await expect.element(screen.getByRole("img", { name: "New inbox item" })).toBeVisible();
  const sources = screen.getByText("Source updates", { exact: true });
  await userEvent.click(sources);
  const failedSource = screen.getByRole("listitem").filter({
    hasText: /acme\/granite.*Last successful update.*Source update failed/,
  });
  await expect.element(failedSource).toBeVisible();
  await userEvent.click(sources);
  expect(Object.keys(JSON.parse(localStorage.getItem(seenKey) ?? "{}"))).toEqual([request.id]);
  await userEvent.click(screen.getByRole("button", { name: "Details", exact: true }));
  await expect.element(screen.getByRole("button", { name: "Hide details" })).toBeVisible();
  await act(() => fixture.registry.set(fixture.view, publication(2, "2026-11-30T21:15:00Z")));
  await expect.element(screen.getByRole("button", { name: "Hide details" })).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "New inbox item" })).toBeVisible();
  await userEvent.click(inputTab);
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(screen.getByRole("tab", { name: /Pending merges/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(screen.getByText("Failing checks: tests")).toBeVisible();
  await expect.element(screen.getByText("Commits after review: 1")).toBeVisible();
  const waiting = screen.getByRole("tabpanel").element().querySelector("details");
  expect(waiting?.open).toBe(false);
  await userEvent.click(screen.getByText(/Waiting before merge/));
  await expect
    .element(screen.getByRole("heading", { name: "Schedule the receiving crew" }))
    .toBeVisible();
  const search = screen.getByRole("searchbox", { name: "Search Board" });
  await userEvent.fill(search, "schedule the receiving crew");
  await expect
    .element(screen.getByRole("tab", { name: /Pending merges/ }))
    .toHaveTextContent("Pending merges 1");
  await userEvent.clear(search);
  await userEvent.click(screen.getByRole("tab", { name: /Projects/ }));
  await expect.element(screen.getByRole("heading", { name: "Meadow" })).toBeVisible();
  await expect.element(screen.getByText("Meadow Lead")).toBeVisible();
  await expect.element(screen.getByText("Milestone: ORCHARD")).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "acme/orchard#2" })).toBeVisible();
  await expect.element(screen.getByText("acme/granite#3")).not.toBeInTheDocument();
  expect(screen.container.querySelector("a[href*='unresolved-board-project-lead']")).toBeNull();
  await expect
    .element(screen.getByRole("link", { name: "Moss Lead" }))
    .toHaveAttribute(
      "href",
      `/linked/${environmentId}/${snoozedLead.environment}/${snoozedLead.thread}`,
    );
  await userEvent.fill(search, "meadow");
  await expect.element(inputTab).toHaveTextContent("Inbox 0");
  await expect.element(screen.getByRole("heading", { name: "Granite" })).not.toBeInTheDocument();
});

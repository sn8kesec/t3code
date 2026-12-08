import { StrictMode } from "react";
import { EnvironmentId, ProjectId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { createWorkspaceFocusController, workspaceAreaProps } from "../../lib/workspaceFocus";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { PanelLayoutControls } from "./PanelLayoutControls";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import {
  selectThreadDetailsPopoverOpen,
  useThreadDetailsPopoverStore,
} from "./threadDetailsPopover";
import { ThreadRepositorySections } from "./ThreadRepositorySections";
import { useThreadRepositoryPinsStore } from "../../threadRepositoryPinsStore";

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: null, error: null }) as never,
}));

const threadA: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-a"),
};
const threadB: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-b"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup() {
  useThreadDetailsPopoverStore.setState({ openThreadKey: null });
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

const popoverOpen = (threadRef: ScopedThreadRef) =>
  selectThreadPanelOpen(
    useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
    threadRef,
    "popover",
  );

function Card({
  threadRef,
  inline,
  fixture,
  rows = 1,
  automationRows = 0,
  serverOverflowRows = 0,
  issueListRows = 0,
}: {
  threadRef: ScopedThreadRef;
  inline: boolean;
  fixture: ReturnType<typeof setup>;
  /** Rows of 100px shown at full density. Compact always takes 50px. */
  rows?: number;
  /** Rows of 100px in an automations list shown at full density. */
  automationRows?: number;
  /** Rows of 100px that expanded server lists add, which density ignores. */
  serverOverflowRows?: number;
  /** Rows of 100px that expanded linked issues add, which density ignores. */
  issueListRows?: number;
}) {
  const presentation = inline ? "inline" : "popover";
  const inlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "inline"),
  );
  const isPopoverOpen = useThreadDetailsPopoverStore((state) =>
    selectThreadDetailsPopoverOpen(state.openThreadKey, threadRef),
  );
  const open = inline ? inlineOpen : isPopoverOpen;
  return (
    // The web root renders in StrictMode, which re-runs ref callbacks on every mount.
    <StrictMode>
      <PanelLayoutControls
        showTerminalControl={false}
        showRightPanelControl={false}
        terminalAvailable={false}
        terminalOpen={false}
        terminalShortcutLabel={null}
        threadPanelOpen={open}
        threadPanelPresentation={presentation}
        threadPanelPopoverHandle={fixture.handle}
        threadPanelShortcutLabel={null}
        rightPanelAvailable={false}
        rightPanelOpen={false}
        rightPanelShortcutLabel={null}
        onToggleTerminal={() => {}}
        onToggleThreadPanel={() =>
          useRightPanelStore.getState().toggleThreadPanel(threadRef, presentation)
        }
        onToggleRightPanel={() => {}}
      />
      <div {...workspaceAreaProps("composer", 2)}>
        <input aria-label="Thread composer" />
      </div>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          registerTimeline: () => {},
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: inline ? placement : null,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey={String(rows)}
        >
          {(density) => (
            <>
              <p style={{ height: density === "full" ? rows * 100 : 50 }}>
                Details for {threadRef.threadId}
              </p>
              {density === "full" && automationRows > 0 ? (
                <section data-thread-automations-panel style={{ height: automationRows * 100 }} />
              ) : null}
              {density === "full" && serverOverflowRows > 0 ? (
                <div
                  data-thread-details-server-overflow
                  style={{ height: serverOverflowRows * 100 }}
                />
              ) : null}
              {issueListRows > 0 ? (
                <div data-thread-details-issue-list style={{ height: issueListRows * 100 }} />
              ) : null}
            </>
          )}
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>
  );
}

it("keeps details pinned while using the thread and across layout changes", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const toggle = page.getByRole("button", { name: "Toggle thread details panel" });
  const details = page.getByText("Details for thread-b");
  const composer = page.getByRole("textbox", { name: "Thread composer" });

  await toggle.click();
  await expect.element(details).toBeVisible();
  await composer.click();
  await composer.fill("Keep working in the thread");
  await userEvent.keyboard("{Escape}");
  await expect.element(details).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");

  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} />);
  await expect.element(details).toBeVisible();
  // Losing the room again hides the card instead of floating it over the chat.
  await screen.rerender(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await expect.element(details).not.toBeInTheDocument();
  await expect.element(composer).toHaveFocus();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  expect(popoverOpen(threadB)).toBe(true);

  await toggle.click();
  await expect.element(details).toBeVisible();
  await toggle.click();
  await expect.element(details).not.toBeInTheDocument();
  expect(popoverOpen(threadB)).toBe(true);
  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} />);
  await expect.element(details).toBeVisible();
});

it("cycles focus out of pinned details without closing them", async () => {
  using fixture = setup();
  const focus = createWorkspaceFocusController(document);
  using _cleanup = { [Symbol.dispose]: focus.dispose };
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const toggle = page.getByRole("button", { name: "Toggle thread details panel" });
  (toggle.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const details = page.getByRole("dialog", { name: "Thread details" });
  await expect.element(details).toBeVisible();

  expect(focus.focus("details")).toBe(true);
  await expect.element(details).toHaveFocus();
  expect(focus.move(1)).toBe(true);
  await expect.element(page.getByRole("textbox", { name: "Thread composer" })).toHaveFocus();
  await expect.element(details).toBeVisible();
});

it("removes the leaving thread's popup on a thread switch", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await page.getByRole("button", { name: "Toggle thread details panel" }).click();
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  await screen.rerender(<Card threadRef={threadA} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await expect.element(page.getByText("Details for thread-a")).not.toBeInTheDocument();
});

it("reopens after a normal close", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const toggle = page.getByRole("button", { name: "Toggle thread details panel" });
  await toggle.click();
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await toggle.click();
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await toggle.click();
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("keeps a pinned card hidden instead of floating it when there is no room", async () => {
  using fixture = setup();
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, true));
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  expect(popoverOpen(threadB)).toBe(true);
  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("returns to full density when hidden items make the content fit", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline fixture={fixture} rows={6} />);
  const card = page.getByRole("region", { name: "Thread details" });
  await expect.element(card).toHaveAttribute("data-density", "compact");

  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} rows={2} />);
  await expect.element(card).toHaveAttribute("data-density", "full");
});

it("keeps full density when many automations make the content tall", async () => {
  using fixture = setup();
  await using _screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={2} automationRows={6} />,
  );
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .toHaveAttribute("data-density", "full");
});

it("stays full while expanded server rows overflow", async () => {
  using fixture = setup();
  await using _screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={2} serverOverflowRows={4} />,
  );
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .toHaveAttribute("data-density", "full");
});

it("stays full while expanded issue rows overflow", async () => {
  using fixture = setup();
  await using _screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={2} issueListRows={6} />,
  );
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .toHaveAttribute("data-density", "full");
});

it("keeps the repository list reachable after Show more expands it", async () => {
  using fixture = setup();
  for (let index = 1; index <= 30; index++) {
    useThreadRepositoryPinsStore
      .getState()
      .pin(threadB, { repositoryPath: `/repos/repo-${index}`, name: `repo-${index}` });
  }
  await using _screen = await render(
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          registerTimeline: () => {},
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: placement,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadB}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey="repositories"
        >
          {(density) =>
            // As ThreadDetailsPanel does, essential density drops the repository section.
            density === "essential" ? null : (
              <ThreadRepositorySections
                environmentId={threadB.environmentId}
                threadId={threadB.threadId}
                projectId={ProjectId.make("project")}
                isServerThread={false}
                threadCwd="/repos"
                taskFolder={null}
                reachesTracked
                onTaskFolderChange={() => {}}
                explainsEmpty={false}
                showActions={false}
              />
            )
          }
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>,
  );
  await page.getByRole("button", { name: "Show 26 more" }).click();

  await expect.element(page.getByRole("button", { name: "Show fewer" })).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .not.toHaveAttribute("data-density", "essential");
});

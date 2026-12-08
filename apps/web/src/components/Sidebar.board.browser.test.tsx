import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { EnvironmentId, ProjectId, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import { findPinnedChief } from "~/components/board/boardSidebar";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../test/render";
import { pointerReorder } from "../../test/reorder";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("only anchors the Board to an unambiguous pinned Chief", () => {
  const chief = { title: " Chief " };
  const duplicate = { title: "chief" };
  const renamed = { title: "Project Lead" };
  expect(findPinnedChief([renamed, chief])).toBe(chief);
  expect(findPinnedChief([renamed])).toBeUndefined();
  expect(findPinnedChief([chief, duplicate])).toBeUndefined();
});

it("keeps Chief and Board together while reordering projects and pins, and opens Board without creating work", async () => {
  await page.viewport(1400, 900);
  const chief = { ...threadWithHistory("chief", 1), title: "Chief", pinOrderKey: "t" };
  const board = { ...threadWithHistory("board-chat", 1), title: "Board", pinOrderKey: "a" };
  const other = { ...threadWithHistory("other", 1), pinOrderKey: "m" };
  const neighbor = ProjectId.make("neighbor");
  const activeThreads = Array.from({ length: 8 }, (_, index) =>
    threadWithHistory(`active-${index}`, 1),
  );
  const neighborThread = { ...threadWithHistory("neighbor-thread", 1), projectId: neighbor };
  using _environment = installFakeEnvironment(
    [chief, board, other, neighborThread, ...activeThreads],
    {
      acceptCommands: true,
      primaryProject: { pinnedAt: "2026-03-17T19:12:28.000Z" },
      extraProjects: [{ id: neighbor, title: "neighbor" }],
    },
  );
  const contents = JSON.stringify({
    schema: 1,
    lineage: "fixture",
    host: { environment: ENVIRONMENT_ID },
    generation: 1,
    written: "2026-12-01T18:00:00Z",
    sources: [],
    hidden: [],
    sections: {
      move: [
        {
          id: "review-export",
          decision: "Review the export",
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
        {
          id: "pr:acme/export#1",
          action: "merge",
          decision: "Merge the export",
          reason: "",
          who_acts_next: "you",
          blocker: null,
          lead: null,
          pr: { repository: "acme/export", number: 1, title: "Export", head: null },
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
  });
  let reads = 0;
  using _publication = answerRpc(WS_METHODS.projectsReadFile, () => {
    reads++;
    return Effect.succeed({
      relativePath: ".local/share/chief/board/board-view.json",
      contents,
      exists: true,
      byteLength: contents.length,
      truncated: false,
    });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [`/${ENVIRONMENT_ID}/${other.id}`],
    }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot supplies its own route tree and environment.
    router: false,
  });
  const entry = screen.getByTestId("sidebar-chief-board");
  const chiefRow = screen.getByTestId("sidebar-row-card").filter({ hasText: "Chief" });
  const boardChat = screen.getByTestId("sidebar-row-card").filter({ hasText: "Board" });
  const otherChat = screen.getByTestId("sidebar-row-card").filter({ hasText: other.title });
  await expect.element(entry).toBeVisible();
  await expect.element(screen.getByLabelText("Board items awaiting your action: 2")).toBeVisible();
  expect(entry.element().closest("li")?.nextElementSibling).toBe(
    screen.getByTestId("sidebar-pinned-header").element(),
  );
  expect(chiefRow.element().closest("li")?.nextElementSibling).toBe(entry.element().closest("li"));
  await expect.element(boardChat).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
  const project = screen.getByRole("button", { name: "Reorder render" });
  const adjacent = screen.getByRole("button", { name: "Reorder neighbor" });
  expect(
    project.element().compareDocumentPosition(adjacent.element()) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  // Expanding render animates the neighbor handle. Hover waits for it to stop moving.
  await userEvent.hover(adjacent);
  await pointerReorder(project.element(), adjacent.element());
  await vi.waitFor(() =>
    expect(
      adjacent.element().compareDocumentPosition(project.element()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy(),
  );
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${other.id}`);
  expect(chiefRow.element().closest("li")?.nextElementSibling).toBe(entry.element().closest("li"));

  const commandsBeforeOpen = [...dispatchedCommands()];
  await userEvent.click(entry);
  await expect.element(screen.getByRole("heading", { name: "Chief Board" })).toBeVisible();
  await expect.element(screen.getByText("Review the export")).toBeVisible();
  expect(router.state.location.pathname).toBe("/board");
  expect(router.state.location.search).toMatchObject({ environment: ENVIRONMENT_ID });
  expect(screen.container.querySelector("[data-thread-context-drop]")).toBeNull();
  expect(dispatchedCommands()).toEqual(commandsBeforeOpen);

  await pointerReorder(boardChat.element(), otherChat.element());
  await vi.waitFor(() => {
    expect(
      otherChat.element().compareDocumentPosition(boardChat.element()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
  expect(chiefRow.element().closest("li")?.nextElementSibling).toBe(entry.element().closest("li"));
  expect(
    entry.element().compareDocumentPosition(otherChat.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();

  using _clock = fakeTimers();
  await act(() =>
    router.navigate({
      to: "/board",
      search: { environment: EnvironmentId.make("another-environment") },
    }),
  );
  vi.setSystemTime(new Date("2040-01-01T00:00:00Z"));
  const readsBeforePoll = reads;
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(reads).toBeGreaterThan(readsBeforePoll);

  const sidebarToggle = screen.getByRole("button", { name: "Toggle main sidebar", exact: true });
  await userEvent.click(sidebarToggle);
  expect(sidebarToggle.element().getAttribute("aria-pressed")).toBe("false");
  const readsWhileClosed = reads;
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(reads).toBe(readsWhileClosed);

  await userEvent.click(sidebarToggle);
  expect(sidebarToggle.element().getAttribute("aria-pressed")).toBe("true");
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(reads).toBeGreaterThan(readsWhileClosed);
});

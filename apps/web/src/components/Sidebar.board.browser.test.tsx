import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { ProjectId, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import { findPinnedChief } from "~/components/board/boardSidebar";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useUiStateStore } from "~/uiStateStore";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";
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

it.each([
  { sidebar: "project folders", boringSidebarEnabled: true },
  { sidebar: "classic", boringSidebarEnabled: false },
])(
  "opens Board and keeps it beside Chief when reordering in $sidebar",
  async ({ boringSidebarEnabled }) => {
    await page.viewport(1400, 900);
    const chief = { ...threadWithHistory("chief", 1), title: "Chief", pinOrderKey: "t" };
    const board = {
      ...threadWithHistory("board-chat", 1),
      title: "Board",
      pinOrderKey: "a",
    };
    const other = { ...threadWithHistory("other", 1), pinOrderKey: "m" };
    const neighbor = ProjectId.make("neighbor");
    const activeThreads = Array.from({ length: 8 }, (_, index) =>
      threadWithHistory(`active-${index}`, 1),
    );
    const neighborThread = {
      ...threadWithHistory("neighbor-thread", 1),
      projectId: neighbor,
    };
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
        ],
        stuck: [],
        working: [],
        waiting: [],
        closed: [],
      },
    });
    using _publication = answerRpc(WS_METHODS.projectsReadFile, () =>
      Effect.succeed({
        relativePath: ".local/share/chief/board/board-view.json",
        contents,
        exists: true,
        byteLength: contents.length,
        truncated: false,
      }),
    );
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const initialUiState = useUiStateStore.getState();
    using _uiState = { [Symbol.dispose]: () => useUiStateStore.setState(initialUiState) };
    useUiStateStore.setState({
      projectOrder: [],
      folderThreadOrders: {},
      sidebarProjectScopeKeys: [],
      projectExpandedById: {},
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
    expect(entry.element().closest("li")?.nextElementSibling).toBe(
      screen.getByTestId("sidebar-pinned-header").element(),
    );
    expect(chiefRow.element().closest("li")?.nextElementSibling).toBe(
      entry.element().closest("li"),
    );
    await expect.element(boardChat).toBeVisible();

    if (boringSidebarEnabled) {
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
      expect(chiefRow.element().closest("li")?.nextElementSibling).toBe(
        entry.element().closest("li"),
      );
    }

    const commandsBeforeOpen = [...dispatchedCommands()];
    await userEvent.click(entry);
    await expect.element(screen.getByRole("heading", { name: "Chief Board" })).toBeVisible();
    await expect.element(screen.getByText("Review the export")).toBeVisible();
    expect(router.state.location.pathname).toBe("/board");
    expect(router.state.location.search).toMatchObject({ environment: ENVIRONMENT_ID });
    expect(screen.container.querySelector("[data-thread-context-drop]")).toBeNull();
    expect(dispatchedCommands()).toEqual(commandsBeforeOpen);

    const boardChatFirst = Boolean(
      boardChat.element().compareDocumentPosition(otherChat.element()) &
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const [firstPin, secondPin] = boardChatFirst ? [boardChat, otherChat] : [otherChat, boardChat];
    if (boringSidebarEnabled) {
      await pointerReorder(secondPin.element(), firstPin.element());
    } else {
      await userEvent.hover(secondPin);
      const source = secondPin.element().getBoundingClientRect();
      const x = source.left + source.width / 2;
      await commands.pointerDown();
      try {
        await commands.moveTestPointer(x, source.top + source.height / 2 - 10, 2);
        await expect.element(screen.getByText("Pinned", { exact: true })).toBeVisible();
        const target = firstPin.element().getBoundingClientRect();
        expect(target.top).toBeGreaterThanOrEqual(entry.element().getBoundingClientRect().bottom);
        await commands.moveTestPointer(x, target.top + target.height / 2, 8);
      } finally {
        await commands.pointerUp();
      }
    }
    await vi.waitFor(() => {
      expect(
        secondPin.element().compareDocumentPosition(firstPin.element()) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });
    expect(chiefRow.element().closest("li")?.nextElementSibling).toBe(
      entry.element().closest("li"),
    );
    expect(
      entry.element().compareDocumentPosition(otherChat.element()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  },
);

import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { type ChiefDesignation, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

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

const ops = { ...threadWithHistory("ops", 1), title: "Ops" };
const titledChief = {
  ...threadWithHistory("titled-chief", 1),
  title: "Chief",
  pinnedAt: "2026-03-17T19:12:28.000Z",
  pinOrderKey: "a",
};
const other = threadWithHistory("other", 1);

const renderWithDesignation = async (designation: ChiefDesignation) => {
  await page.viewport(1400, 900);
  const environment = installFakeEnvironment([ops, titledChief, other], { chiefInbox: true });
  const status = answerRpc(WS_METHODS.chiefInboxSubscribe, () =>
    Stream.make({
      threadId: designation.state === "active" ? designation.threadId : null,
      unreadCount: 0,
      canDesignate: false,
      designation,
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${other.id}`] }),
  );
  await router.load();
  const screen = await render(<AppRoot router={router} />, { router: false });
  return {
    screen,
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      status[Symbol.dispose]();
      environment[Symbol.dispose]();
    },
  };
};

it("puts an unpinned designated Chief in the Chief slot once, ahead of a pinned thread titled Chief", async () => {
  await using rendered = await renderWithDesignation({
    state: "active",
    threadId: ops.id,
    title: "Ops",
  });
  const { screen } = rendered;
  const board = screen.getByTestId("sidebar-chief-board");
  await expect.element(board).toBeVisible();
  const opsRows = screen.getByTestId("sidebar-row-card").filter({ hasText: "Ops" });
  await vi.waitFor(() => expect(opsRows.elements()).toHaveLength(1));
  expect(opsRows.element().closest("li")?.nextElementSibling).toBe(board.element().closest("li"));
  // The title fallback no longer applies, so the pinned "Chief" stays an ordinary pin.
  const titledRows = screen.getByTestId("sidebar-row-card").filter({ hasText: "Chief" });
  expect(titledRows.elements()).toHaveLength(1);
  expect(
    board.element().compareDocumentPosition(titledRows.element()) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it("shows Chief unavailable for an archived designation instead of falling back to the title", async () => {
  await using rendered = await renderWithDesignation({
    state: "unavailable",
    threadId: ops.id,
    reason: "archived",
  });
  const { screen } = rendered;
  const unavailable = screen.getByTestId("sidebar-chief-unavailable");
  await expect.element(unavailable).toBeVisible();
  await expect.element(unavailable).toHaveTextContent("Chief unavailable");
  const board = screen.getByTestId("sidebar-chief-board");
  expect(unavailable.element().closest("li")?.nextElementSibling).toBe(
    board.element().closest("li"),
  );
  const titledRow = screen.getByTestId("sidebar-row-card").filter({ hasText: "Chief" });
  expect(
    board.element().compareDocumentPosition(titledRow.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

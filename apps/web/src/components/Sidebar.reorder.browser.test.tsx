import "~/index.css";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { THREAD_CONTEXT_DROP_EVENT } from "./chat/threadContextDrag";
import { ProjectId } from "@t3tools/contracts";
import { readPersistedState, useUiStateStore } from "~/uiStateStore";
import { keyboardReorder, pointerReorder } from "../../test/reorder";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer.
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

it("reorders project and thread rows and restores both orders", async () => {
  await page.viewport(1400, 900);
  const secondProject = ProjectId.make("second-project");
  const first = threadWithHistory("first", 1);
  const groupedId = ProjectId.make("render-workspace");
  const second = { ...threadWithHistory("second", 1), projectId: groupedId };
  const repositoryIdentity = {
    canonicalKey: "github.com/example/render",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "https://github.com/example/render.git",
    },
  };
  const third = { ...threadWithHistory("third", 1), projectId: secondProject };
  using _environment = installFakeEnvironment([first, second, third], {
    primaryProject: { repositoryIdentity, pinnedAt: "2026-03-17T19:12:28.000Z" },
    extraProjects: [
      { id: secondProject, title: "second project" },
      { id: groupedId, title: "render-workspace", repositoryIdentity },
    ],
  });
  const settings = {
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    sidebarProjectGroupingMode: "repository" as const,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  };
  __setClientSettingsForTests(settings);
  const initial = useUiStateStore.getState();
  using _order = { [Symbol.dispose]: () => useUiStateStore.setState(initial) };
  useUiStateStore.setState({
    projectOrder: [],
    folderThreadOrders: {},
    sidebarProjectScopeKeys: [],
    projectExpandedById: {},
  });
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`],
    }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot provides the router for its sidebar.
    router: false,
  });
  const secondRow = screen.getByTestId("sidebar-row-folder").filter({ hasText: /Thread second/ });
  await expect.element(secondRow).toBeVisible();
  expect(secondRow.element().getAttribute("aria-current")).not.toBe("page");
  (secondRow.element() as HTMLElement).focus();
  await userEvent.keyboard("[Space]");
  await vi.waitFor(() => expect(router.state.location.pathname).toContain(String(second.id)));

  for (const [kind, rows] of [
    ["project", screen.getByRole("button", { name: /^Reorder (render|second project)$/ })],
    [
      "thread",
      screen.getByTestId("sidebar-row-folder").filter({ hasText: /Thread (first|second)/ }),
    ],
  ] as const) {
    await expect.element(rows.nth(1)).toBeVisible();
    const keyboardHandle = (index: number) => {
      const row = rows.nth(index).element();
      if (kind === "project") return row;
      const handle = row.closest("li")?.querySelector("button[aria-label^='Reorder ']");
      expect(handle).not.toBeNull();
      return handle!;
    };
    await vi.waitFor(() => expect(keyboardHandle(0).hasAttribute("aria-describedby")).toBe(true));
    const order = () => rows.elements().map((row) => row.getAttribute("aria-label"));
    const original = order();
    const reversed = [...original].reverse();

    await pointerReorder(rows.nth(0).element(), rows.nth(1).element());
    await vi.waitFor(() => expect(order()).toEqual(reversed));
    await keyboardReorder(keyboardHandle(0), "ArrowDown", "Escape");
    expect(order()).toEqual(reversed);
    await keyboardReorder(keyboardHandle(0), "ArrowDown");
    await vi.waitFor(() => expect(order()).toEqual(original));
    await keyboardReorder(keyboardHandle(1), "ArrowUp");
    await vi.waitFor(() => expect(order()).toEqual(reversed));

    window.dispatchEvent(new Event("beforeunload"));
    const saved = readPersistedState();
    await act(() =>
      useUiStateStore.setState(
        kind === "project" ? { projectOrder: [] } : { folderThreadOrders: {} },
      ),
    );
    await vi.waitFor(() => expect(order()).toEqual(original));
    await act(() => useUiStateStore.setState(saved));
    await vi.waitFor(() => expect(order()).toEqual(reversed));
  }
  const composer = screen.container.querySelector("[data-thread-context-drop]");
  expect(composer).not.toBeNull();
  const received = vi.fn((event: Event) => {
    event.stopImmediatePropagation();
    return (event as CustomEvent).detail;
  });
  composer!.addEventListener(THREAD_CONTEXT_DROP_EVENT, received, { once: true, capture: true });
  const rows = screen
    .getByTestId("sidebar-row-folder")
    .filter({ hasText: /Thread (first|second)/ });
  const source = rows.nth(0).element();
  const orders = useUiStateStore.getState().folderThreadOrders;
  await pointerReorder(source, composer!, true);
  const sourceRef = parseScopedThreadKey(
    source.closest("[data-thread-item]")?.getAttribute("data-thread-item") ?? "",
  );
  expect(received).toHaveReturnedWith([sourceRef]);
  expect(useUiStateStore.getState().folderThreadOrders).toBe(orders);
});

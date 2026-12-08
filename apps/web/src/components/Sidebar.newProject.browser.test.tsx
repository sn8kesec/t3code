import "~/index.css";
import "~/components/ChatView";
import { createMemoryHistory } from "@tanstack/react-router";
import { ProjectId, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { getProjectOrderKey } from "@t3tools/client-runtime/state/project-grouping";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import { openCommandPalette } from "~/commandPaletteBus";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useUiStateStore } from "~/uiStateStore";
import {
  answerRpc,
  emitProject,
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

it("shows a created empty project first in manual order, even with a project scope", async () => {
  await page.viewport(1400, 900);
  const first = threadWithHistory("first", 1);
  using _environment = installFakeEnvironment([first], {
    acceptCommands: true,
    newProjectsRoot: "/workspace",
  });
  const created = {
    id: ProjectId.make("new-project"),
    title: "new-project",
    workspaceRoot: "/workspace/new-project",
  };
  using _rpc = answerRpc(WS_METHODS.projectsCreateNew, () =>
    emitProject(created).pipe(
      Effect.as({ projectId: created.id, workspaceRoot: created.workspaceRoot }),
    ),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    sidebarProjectSortOrder: "manual",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const initial = useUiStateStore.getState();
  using _order = { [Symbol.dispose]: () => useUiStateStore.setState(initial) };
  const firstKey = getProjectOrderKey({
    environmentId: ENVIRONMENT_ID,
    workspaceRoot: "/workspace/render",
  });
  useUiStateStore.setState({
    projectOrder: [firstKey],
    sidebarProjectScopeKeys: [firstKey],
    projectExpandedById: {},
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot provides the router for the creation flow.
    router: false,
  });
  const folders = screen.getByTestId("sidebar-project-folder");
  await expect.element(folders.first()).toBeVisible();
  expect(
    folders.first().element().querySelector("[data-sidebar-row]")?.getAttribute("data-sidebar-row"),
  ).toBe(`folder:${firstKey}`);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("New project", { exact: true }).click();
  await page.getByRole("dialog").getByRole("combobox").fill(created.title);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(router.state.location.pathname).toMatch(/^\/draft\//));
  await vi.waitFor(() => expect(folders.first().element().textContent).toContain(created.title));
  await act(() => useUiStateStore.getState().setSidebarProjectScopeKeys([]));
  await vi.waitFor(() => expect(folders.first().element().textContent).toContain(created.title));
  await expect.element(folders.nth(1)).toBeVisible();
  expect(
    folders.nth(1).element().querySelector("[data-sidebar-row]")?.getAttribute("data-sidebar-row"),
  ).toBe(`folder:${firstKey}`);
});

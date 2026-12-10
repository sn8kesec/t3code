import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { ProjectId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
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

it("lists supervised threads under their supervisor and returns one when its link is removed", async () => {
  await page.viewport(1400, 900);
  const chief = { ...threadWithHistory("chief", 1), title: "Chief", pinOrderKey: "a" };
  const lead = { ...threadWithHistory("lead", 1), pinOrderKey: "m" };
  const last = { ...threadWithHistory("last", 1), pinOrderKey: "t" };
  const neighbor = ProjectId.make("neighbor");
  const underChief = { ...threadWithHistory("under-chief", 1), supervisorThreadId: chief.id };
  const underLead = {
    ...threadWithHistory("under-lead", 1),
    projectId: neighbor,
    supervisorThreadId: lead.id,
  };
  using _environment = installFakeEnvironment([chief, lead, last, underChief, underLead], {
    acceptCommands: true,
    extraProjects: [{ id: neighbor, title: "neighbor" }],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${last.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const row = (testId: string, title: string) =>
    screen.getByTestId(testId).filter({ hasText: title });
  const item = (testId: string, title: string) => row(testId, title).element().closest("li")!;
  const board = screen.getByTestId("sidebar-chief-board");

  await expect.element(row("sidebar-row-folder", underChief.title)).toBeInTheDocument();
  expect(item("sidebar-row-card", "Chief").nextElementSibling).toBe(
    item("sidebar-row-folder", underChief.title),
  );
  expect(item("sidebar-row-folder", underChief.title).nextElementSibling).toBe(
    board.element().closest("li"),
  );
  // Only a row from another project shows its project's icon.
  const projectIcon = (title: string) =>
    item("sidebar-row-folder", title).querySelector('[data-testid="sidebar-row-other-project"]');
  expect(projectIcon(underLead.title)).not.toBeNull();
  expect(projectIcon(underChief.title)).toBeNull();

  await pointerReorder(
    row("sidebar-row-card", last.title).element(),
    row("sidebar-row-card", lead.title).element(),
  );
  await vi.waitFor(() =>
    expect(item("sidebar-row-card", last.title).nextElementSibling).toBe(
      item("sidebar-row-card", lead.title),
    ),
  );
  expect(item("sidebar-row-card", lead.title).nextElementSibling).toBe(
    item("sidebar-row-folder", underLead.title),
  );
  expect(
    dispatchedCommands().filter(
      (command) => "threadId" in command && command.threadId === underLead.id,
    ),
  ).toEqual([]);

  await userEvent.click(row("sidebar-row-folder", underChief.title), { button: "right" });
  await userEvent.hover(page.getByText("Supervised by", { exact: true }));
  await userEvent.click(page.getByText("No supervisor"));
  await vi.waitFor(() =>
    expect(item("sidebar-row-card", "Chief").nextElementSibling).toBe(
      board.element().closest("li"),
    ),
  );
  expect(dispatchedCommands().at(-1)).toMatchObject({
    type: "thread.supervisor.set",
    threadId: underChief.id,
    supervisorThreadId: null,
  });
});

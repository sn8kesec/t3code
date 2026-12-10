import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SupervisedThreadsSettings } from "./SupervisedThreadsSettings";

const environmentId = EnvironmentId.make("local-desktop");
const setSupervisor = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" })));
const shell = (id: string, title: string, supervisorThreadId?: string) => ({
  environmentId: "local-desktop",
  id,
  title,
  supervisorThreadId,
  archivedAt: null,
});

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShells: (() => [
    shell("chief", "Chief"),
    shell("supervisor", "Supervisor", "chief"),
    shell("stray", "Stray", "deleted"),
  ]) as never,
}));

vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => setSupervisor) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({ scope: { environmentIds: [environmentId] } })) as never,
}));

it("lists each link, including a broken one, and removes it", async () => {
  await using _screen = await render(<SupervisedThreadsSettings />);
  await expect.element(page.getByText("Supervised by Chief")).toBeVisible();
  await expect.element(page.getByText("Supervised by an unavailable thread")).toBeVisible();

  await page.getByRole("button", { name: "Remove" }).first().click();
  expect(setSupervisor).toHaveBeenCalledWith({
    environmentId,
    input: { threadId: ThreadId.make("supervisor"), supervisorThreadId: null },
  });
});

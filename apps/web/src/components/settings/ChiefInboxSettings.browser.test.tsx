import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ChiefInboxSettings } from "./ChiefInboxSettings";

const primary = EnvironmentId.make("local-desktop");
const linked = EnvironmentId.make("linked-environment");
const state = vi.hoisted(() => ({ environmentIds: [] as EnvironmentId[] }));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironment: (() => ({
    environmentId: primary,
    serverConfig: { environment: { capabilities: { chiefInbox: true } } },
  })) as never,
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({ scope: { environmentIds: state.environmentIds } })) as never,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: { threadId: null, canDesignate: true, unreadCount: 0 },
  })) as never,
}));

it("shows the Chief selector only when the Settings scope includes the local desktop", async () => {
  state.environmentIds = [linked];
  await using screen = await render(<ChiefInboxSettings />);
  const selector = page.getByRole("combobox", { name: "Choose the Chief thread" });
  await expect.element(selector).not.toBeInTheDocument();

  state.environmentIds = [primary];
  await screen.rerender(<ChiefInboxSettings />);
  await expect.element(selector).toBeVisible();

  state.environmentIds = [linked];
  await screen.rerender(<ChiefInboxSettings />);
  await expect.element(selector).not.toBeInTheDocument();
});

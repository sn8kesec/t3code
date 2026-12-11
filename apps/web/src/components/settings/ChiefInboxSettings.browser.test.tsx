import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ChiefInboxSettings } from "./ChiefInboxSettings";

const primary = EnvironmentId.make("local-desktop");
const linked = EnvironmentId.make("linked-environment");
const state = vi.hoisted(() => ({
  environmentIds: [] as EnvironmentId[],
  supportsEnrollment: false,
  chiefId: null as ThreadId | null,
  refreshEnrollment: vi.fn(),
  enrolled: false,
  command: vi.fn(async () => ({ _tag: "Success" })),
}));
const enrollmentAtom = Atom.make(null);
const canManage = Atom.make(true);

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironment: (() => ({
    environmentId: primary,
    serverConfig: {
      environment: {
        capabilities: { chiefInbox: true, chiefQuestionEnrollment: state.supportsEnrollment },
      },
    },
  })) as never,
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({ scope: { environmentIds: state.environmentIds } })) as never,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    { environmentId: primary, id: ProjectId.make("fixture"), title: "Project fixture" },
  ]) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      chiefQuestionEnrollment: (() => enrollmentAtom) as never,
      setChief: { ...actual.serverEnvironment.setChief, permissionAtom: () => canManage },
      setChiefQuestionEnrollment: {
        ...actual.serverEnvironment.setChiefQuestionEnrollment,
        permissionAtom: () => canManage,
      },
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.command) as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: function useQuery(query: unknown) {
    const [canEnroll, setCanEnroll] = useState(false);
    if (query === null) return { data: null };
    if (query === enrollmentAtom) {
      return {
        data: { enrolled: state.enrolled, canEnroll },
        refresh: () => {
          state.refreshEnrollment();
          setCanEnroll(state.chiefId !== null);
        },
      };
    }
    return { data: { threadId: state.chiefId, canDesignate: true, unreadCount: 0 } };
  } as never,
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

it("refreshes the selected project's eligibility when the Chief designation changes", async () => {
  state.environmentIds = [primary];
  state.supportsEnrollment = true;
  state.chiefId = null;
  state.refreshEnrollment.mockClear();
  await using screen = await render(<ChiefInboxSettings />);
  const toggle = page.getByRole("switch", { name: "Route project questions to Chief" });
  await expect.element(toggle).toHaveAttribute("aria-checked", "mixed");
  await userEvent.click(page.getByRole("combobox", { name: "Project for Chief questions" }));
  await userEvent.click(page.getByRole("option", { name: "Project fixture" }));
  await expect.element(toggle).toBeDisabled();
  state.chiefId = ThreadId.make("chief");
  await screen.rerender(<ChiefInboxSettings />);
  await expect.element(toggle).toBeEnabled();
  state.chiefId = null;
  await screen.rerender(<ChiefInboxSettings />);
  await expect.element(toggle).toBeDisabled();
  expect(state.refreshEnrollment).toHaveBeenCalledTimes(2);
});

it("sends the selected project's enrollment off when its switch is turned off", async () => {
  state.environmentIds = [primary];
  state.supportsEnrollment = true;
  state.chiefId = ThreadId.make("chief");
  state.enrolled = true;
  state.command.mockClear();
  await using _screen = await render(<ChiefInboxSettings />);
  await userEvent.click(page.getByRole("combobox", { name: "Project for Chief questions" }));
  await userEvent.click(page.getByRole("option", { name: "Project fixture" }));
  const toggle = page.getByRole("switch", { name: "Route project questions to Chief" });
  await expect.element(toggle).toHaveAttribute("aria-checked", "true");
  // The test page loads no stylesheet, so the switch has no size to point at.
  (toggle.element() as HTMLElement).click();
  expect(state.command).toHaveBeenCalledWith({
    environmentId: primary,
    input: { environmentId: primary, projectId: ProjectId.make("fixture"), enrolled: false },
  });
});

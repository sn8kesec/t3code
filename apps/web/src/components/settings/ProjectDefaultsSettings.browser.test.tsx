import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerConfig,
  type ServerProvider,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import type { Project } from "../../types";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const state = vi.hoisted(() => ({
  environment: null as EnvironmentPresentation | null,
  providers: [] as ReadonlyArray<ServerProvider>,
  updateSettings: vi.fn(),
}));
const environmentId = EnvironmentId.make("lead-settings");
const projectId = ProjectId.make("lead-project");
const instanceId = ProviderInstanceId.make("codex");
const inherited = { instanceId, model: "gpt-6.2-sol" };
const override = { instanceId, model: "gpt-5.4" };
const decodeServerConfig = Schema.decodeSync(ServerConfig);

const project: Project = {
  id: projectId,
  environmentId,
  title: "Lead project",
  workspaceRoot: "/workspace/lead",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-12-02T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
};

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: [state.environment!] })) as never,
  useEnvironmentProviders: () => new Map([[environmentId, state.providers]]),
  usePrimaryEnvironmentId: () => environmentId,
  readEnvironment: () => state.environment,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([environmentId]),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [project],
  useServerConfigs: () => new Map([[environmentId, state.environment!.serverConfig!]]),
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.updateSettings) as never,
}));

it("saves a project Lead model and resets it to the environment model", async () => {
  const serverConfig = decodeServerConfig({
    environment: {
      environmentId,
      label: "Desk",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      orchestrationProtocolVersion: 2,
      capabilities: { projectLeads: true },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: project.workspaceRoot,
    keybindingsConfigPath: "/workspace/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: project.createdAt,
        models: [
          { slug: inherited.model, name: "Sol", isCustom: false, capabilities: {} },
          { slug: override.model, name: "GPT-5.4", isCustom: false, capabilities: {} },
        ],
        slashCommands: [],
        skills: [],
      },
    ],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: { leadModelSelection: inherited },
  });
  state.providers = serverConfig.providers;
  state.environment = {
    environmentId,
    label: "Desk",
    displayUrl: "http://localhost:12345",
    relayManaged: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Desk",
        httpBaseUrl: "http://localhost:12345",
        wsBaseUrl: "ws://localhost:12345/ws",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig,
  };
  state.updateSettings
    .mockReset()
    .mockImplementation(async ({ input: { patch } }: { input: { patch: ServerSettingsPatch } }) => {
      const current = state.environment!.serverConfig!;
      const overrides = patch.projectSettingsOverrides?.[projectId];
      const settings = {
        ...current.settings,
        projectSettingsOverrides: overrides == null ? {} : { [projectId]: overrides },
      };
      state.environment = { ...state.environment!, serverConfig: { ...current, settings } };
      return AsyncResult.success(settings);
    });
  const [group] = buildSidebarProjectSnapshots({
    projects: [project],
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: environmentId,
    resolveEnvironmentLabel: () => "Desk",
  });
  const content = () => (
    <SettingsScopeProvider search={{ project: group!.projectKey }} onChange={() => {}}>
      <ProjectDefaultsSettings category="project" />
    </SettingsScopeProvider>
  );
  await using screen = await render(content(), { router: "/settings/threads" });
  const picker = screen.getByRole("button", { name: "Lead model", exact: true });
  const reset = screen.getByRole("button", { name: "Reset Lead model to default" });
  await expect.element(picker).toHaveTextContent("Sol");
  await picker.click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  expect(state.environment.serverConfig!.settings.projectSettingsOverrides[projectId]).toEqual({
    leadModelSelection: override,
  });
  await screen.rerender(content());
  await expect.element(picker).toHaveTextContent("GPT-5.4");

  await reset.click();
  expect(
    state.environment.serverConfig!.settings.projectSettingsOverrides[projectId],
  ).toBeUndefined();
  await screen.rerender(content());
  await expect.element(picker).toHaveTextContent("Sol");
});

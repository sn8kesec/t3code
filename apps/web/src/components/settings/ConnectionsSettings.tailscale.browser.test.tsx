import { AtomRegistry } from "effect/reactivity";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { RegistryContext } from "@effect/atom-react";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  AuthEnvironmentMaintainScope,
  EnvironmentId,
  ServerConfig,
  type DesktopBridge,
  type DesktopServerExposureState,
  type ServerDirectEndpoint,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import type { EnvironmentPresentation } from "../../state/environments";
import { ConnectionsSettings } from "./ConnectionsSettings";

const environmentId = EnvironmentId.make("desktop");
const config = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId,
    label: "Desk",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
    orchestrationProtocolVersion: 2,
    capabilities: {},
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/workspace/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: {},
});
let environment: EnvironmentPresentation = {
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
  serverConfig: config,
};

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: [environment],
    presentationById: new Map([[environmentId, environment]]),
  }),
  useEnvironment: (id) => (id === environmentId ? environment : null),
  usePrimaryEnvironmentId: () => environmentId,
  usePrimaryEnvironment: () => environment,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (id, scope) =>
    id === environmentId && scope === AuthEnvironmentMaintainScope,
  readEnvironmentScope: (id, scope) =>
    id === environmentId && scope === AuthEnvironmentMaintainScope,
}));

function accessFixture({
  desktop,
  managed = false,
  directEndpoints,
}: {
  desktop?: { enabled: boolean };
  managed?: boolean;
  directEndpoints?: ReadonlyArray<ServerDirectEndpoint>;
}) {
  const registry = AtomRegistry.make();
  environment = {
    ...environment,
    serverConfig: {
      ...config,
      ...(managed
        ? {
            managedPolicy: {
              organization: "Fixture",
              lockedSettings: [],
              limits: { clients: ["desktop"] },
            },
          }
        : {}),
      ...(directEndpoints ? { directEndpoints } : {}),
    },
  };
  const exposure: DesktopServerExposureState = {
    mode: "local-only",
    endpointUrl: null,
    advertisedHost: null,
    tailscaleServeEnabled: desktop?.enabled ?? false,
    tailscaleServePort: 443,
  };
  const setTailscaleServeEnabled = vi.fn<DesktopBridge["setTailscaleServeEnabled"]>(
    async ({ enabled, port }) => ({
      ...exposure,
      tailscaleServeEnabled: enabled,
      tailscaleServePort: port ?? exposure.tailscaleServePort,
    }),
  );
  if (desktop) {
    vi.stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getAdvertisedEndpoints: async () => [],
      getServerExposureState: async () => exposure,
      setTailscaleServeEnabled,
      getWslState: async () => ({
        available: false,
        enabled: false,
        wslOnly: false,
        distro: null,
        distros: [],
        preflightError: null,
      }),
    });
  }
  return {
    setTailscaleServeEnabled,
    renderAccessSettings: () =>
      render(
        <RegistryContext.Provider value={registry}>
          <ConnectionsSettings view="access" />
        </RegistryContext.Provider>,
      ),
    [Symbol.dispose]() {
      registry.dispose();
      vi.unstubAllGlobals();
      environment = { ...environment, serverConfig: config };
    },
  };
}

it("opens desktop setup and confirms the restart with no discovered endpoint", async () => {
  using fixture = accessFixture({ desktop: { enabled: false } });
  await using screen = await fixture.renderAccessSettings();
  const toggle = screen.getByRole("switch", { name: "Enable Tailscale HTTPS" });
  await expect.element(toggle).not.toHaveAttribute("aria-disabled", "true");
  await userEvent.click(toggle);
  const dialog = page.getByRole("dialog", { name: "Set up Tailscale HTTPS?" });
  await expect.element(dialog.getByText("Pending MagicDNS endpoint")).toBeVisible();
  expect(fixture.setTailscaleServeEnabled).not.toHaveBeenCalled();
  await userEvent.click(dialog.getByRole("button", { name: "Enable", exact: true }));
  expect(fixture.setTailscaleServeEnabled).toHaveBeenCalledExactlyOnceWith({
    enabled: true,
    port: 443,
  });
});

it("allows a desktop maintainer to disable Serve with an unverified URL under a managed denial", async () => {
  using fixture = accessFixture({ desktop: { enabled: true }, managed: true });
  await using screen = await fixture.renderAccessSettings();
  const toggle = screen.getByRole("switch", { name: "Enable Tailscale HTTPS" });
  await expect.element(toggle).toBeChecked();
  await userEvent.click(toggle);
  const dialog = page.getByRole("alertdialog", { name: "Disable Tailscale HTTPS?" });
  await expect.element(dialog).toBeVisible();
  expect(fixture.setTailscaleServeEnabled).not.toHaveBeenCalled();
  await userEvent.click(dialog.getByRole("button", { name: "Restart and disable" }));
  expect(fixture.setTailscaleServeEnabled).toHaveBeenCalledExactlyOnceWith({
    enabled: false,
    port: 443,
  });
});

it("blocks desktop setup when managed policy denies remote clients", async () => {
  using fixture = accessFixture({ desktop: { enabled: false }, managed: true });
  await using screen = await fixture.renderAccessSettings();
  await expect
    .element(screen.getByText("Fixture's policy does not allow connecting from other devices."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("switch", { name: "Enable Tailscale HTTPS", includeHidden: true }))
    .toHaveAttribute("aria-disabled", "true");
  await expect
    .element(page.getByRole("dialog", { name: "Set up Tailscale HTTPS?" }))
    .not.toBeInTheDocument();
  expect(fixture.setTailscaleServeEnabled).not.toHaveBeenCalled();
});

it("shows the advertised tailnet HTTPS address in Sharing & access without the desktop bridge", async () => {
  using fixture = accessFixture({
    directEndpoints: [
      { kind: "tailnet", httpBaseUrl: "http://100.64.1.2:3773/" },
      { kind: "tailnet", httpBaseUrl: "https://fixture.tailnet.ts.net/" },
    ],
  });
  await using screen = await fixture.renderAccessSettings();
  await expect.element(screen.getByText("https://fixture.tailnet.ts.net/")).toBeVisible();
  await expect
    .element(screen.getByRole("switch", { name: "Enable Tailscale HTTPS" }))
    .not.toBeInTheDocument();
});

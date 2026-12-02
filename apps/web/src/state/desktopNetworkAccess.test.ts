import type { AdvertisedEndpoint, DesktopServerExposureState } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import {
  desktopAdvertisedEndpointsAtom,
  desktopServerExposureStateAtom,
} from "./desktopNetworkAccess";
import { waitForQuerySettled } from "./waitForQuerySettled";

it("loads the desktop exposure setting while endpoint discovery is still pending", async () => {
  const exposure: DesktopServerExposureState = {
    mode: "local-only",
    endpointUrl: null,
    advertisedHost: null,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  };
  const endpoints = Promise.withResolvers<AdvertisedEndpoint[]>();
  vi.stubGlobal("window", {
    desktopBridge: {
      getAdvertisedEndpoints: () => endpoints.promise,
      getServerExposureState: () => Promise.resolve(exposure),
    },
  });
  const registry = AtomRegistry.make();
  const controller = new AbortController();
  try {
    const ready = waitForQuerySettled({
      registry,
      atom: desktopServerExposureStateAtom,
      settle: (value) => value ?? undefined,
      signal: controller.signal,
    });
    const mount = registry.mount(desktopAdvertisedEndpointsAtom);
    expect(await ready).toEqual(exposure);
    expect(registry.get(desktopAdvertisedEndpointsAtom).waiting).toBe(true);
    mount();
  } finally {
    endpoints.resolve([]);
    controller.abort();
    registry.dispose();
    vi.unstubAllGlobals();
  }
});

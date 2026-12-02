import type { DesktopBridge } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

const DESKTOP_NETWORK_ACCESS_STALE_TIME_MS = 30_000;

type DesktopNetworkAccessBridge = Pick<
  DesktopBridge,
  "getAdvertisedEndpoints" | "getServerExposureState"
>;

class DesktopNetworkAccessUnavailableError extends Schema.TaggedError<DesktopNetworkAccessUnavailableError>()(
  "DesktopNetworkAccessUnavailableError",
  {},
) {
  override get message(): string {
    return m(msg("Desktop network access is unavailable."));
  }
}

class DesktopServerExposureStateLoadError extends Schema.TaggedError<DesktopServerExposureStateLoadError>()(
  "DesktopServerExposureStateLoadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return m(msg("Failed to load desktop server exposure state."));
  }
}

class DesktopAdvertisedEndpointsLoadError extends Schema.TaggedError<DesktopAdvertisedEndpointsLoadError>()(
  "DesktopAdvertisedEndpointsLoadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return m(msg("Failed to load advertised desktop endpoints."));
  }
}

function getDesktopNetworkAccessBridge(): DesktopNetworkAccessBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

function createDesktopNetworkAccessAtom<A, E>(
  label: string,
  load: (bridge: DesktopNetworkAccessBridge) => Effect.Effect<A, E>,
) {
  const loadDesktopNetworkAccess = Effect.fn("loadDesktopNetworkAccess")(function* () {
    const bridge = getDesktopNetworkAccessBridge();
    if (!bridge) {
      return yield* new DesktopNetworkAccessUnavailableError();
    }
    return yield* load(bridge);
  });

  return Atom.make(loadDesktopNetworkAccess()).pipe(
    // Retain the snapshot, but let the SWR wrapper revalidate when Settings remounts.
    Atom.keepAlive,
    Atom.swr({
      staleTime: DESKTOP_NETWORK_ACCESS_STALE_TIME_MS,
      revalidateOnMount: true,
    }),
    Atom.withLabel(label),
  );
}

export const desktopServerExposureStateAtom = createDesktopNetworkAccessAtom(
  "desktop:server-exposure",
  (bridge) =>
    Effect.tryPromise({
      try: () => bridge.getServerExposureState(),
      catch: (cause) => new DesktopServerExposureStateLoadError({ cause }),
    }),
);

export const desktopAdvertisedEndpointsAtom = createDesktopNetworkAccessAtom(
  "desktop:advertised-endpoints",
  (bridge) =>
    Effect.tryPromise({
      try: () => bridge.getAdvertisedEndpoints(),
      catch: (cause) => new DesktopAdvertisedEndpointsLoadError({ cause }),
    }),
);

export function refreshDesktopNetworkAccessState(): void {
  appAtomRegistry.refresh(desktopServerExposureStateAtom);
  appAtomRegistry.refresh(desktopAdvertisedEndpointsAtom);
}

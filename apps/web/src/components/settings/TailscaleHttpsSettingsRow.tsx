import { T, useGT } from "gt-react";

import { InlineButton } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function TailscaleHttpsSettingsRow({
  httpsUrl,
  desktop,
  managed,
}: {
  readonly httpsUrl?: string | null | undefined;
  readonly desktop?: {
    readonly enabled: boolean | null;
    readonly updating: boolean;
    readonly loadError: string | null;
    readonly onCheckedChange: (checked: boolean) => void;
  };
  readonly managed?: string | undefined;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();

  return (
    <SettingsRow
      title={searchableSetting("tailscale-https").title}
      managed={managed}
      description={
        httpsUrl ??
        managed ?? (
          <>
            {desktop ? (
              desktop.enabled === null ? (
                <span>{desktop.loadError ?? gt("Loading…")}</span>
              ) : desktop.enabled ? (
                <T>
                  Tailscale Serve is enabled in T3 Code. Its HTTPS address is shown after
                  verification.
                </T>
              ) : (
                <T>Start Tailscale on this machine, then turn on Tailscale Serve here.</T>
              )
            ) : (
              <span>
                {gt(
                  "On a desktop host, enable Tailscale HTTPS in T3 Code. On a CLI host, run {command}. For Link, copy the HTTPS address before {path} from the Pairing URL line.",
                  { command: "t3 pair --tailscale", path: "/pair" },
                )}
              </span>
            )}{" "}
            <InlineButton
              render={
                <a
                  href="https://tailscale.com/docs/how-to/set-up-https-certificates"
                  target="_blank"
                  rel="noreferrer noopener"
                />
              }
            >
              <T>Set up MagicDNS and HTTPS certificates</T>
            </InlineButton>
          </>
        )
      }
      control={
        desktop ? (
          <Switch
            checked={desktop.enabled === true}
            disabled={desktop.enabled === null || desktop.updating || managed !== undefined}
            onCheckedChange={(checked) => desktop.onCheckedChange(checked)}
            aria-label={gt("Enable Tailscale HTTPS")}
          />
        ) : undefined
      }
    />
  );
}

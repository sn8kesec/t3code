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
        httpsUrl ?? (
          <>
            {managed === undefined ? (
              desktop ? (
                desktop.enabled ? (
                  <T>Tailscale Serve is on. T3 Code could not verify its HTTPS address.</T>
                ) : (
                  <T>Start Tailscale on this machine, then turn on Tailscale Serve here.</T>
                )
              ) : (
                <span>
                  {gt(
                    "On the host, open T3 Code desktop to enable Tailscale HTTPS, or run {command} on a CLI host. Use the resulting HTTPS address when linking.",
                    { command: "t3 pair --tailscale" },
                  )}
                </span>
              )
            ) : null}
            {managed === undefined ? (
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
            ) : null}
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

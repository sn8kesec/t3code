import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { TailscaleHttpsSettingsRow } from "./TailscaleHttpsSettingsRow";

it("explains host-side setup in a browser without a desktop bridge", async () => {
  await using screen = await render(<TailscaleHttpsSettingsRow />);
  await expect.element(screen.getByText(/t3 pair --tailscale/)).toBeInTheDocument();
  await expect
    .element(screen.getByText(/Use the resulting HTTPS address when linking/))
    .toBeInTheDocument();
  await expect.element(screen.getByRole("switch")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("link", { name: "Set up MagicDNS and HTTPS certificates" }))
    .toHaveAttribute("href", "https://tailscale.com/docs/how-to/set-up-https-certificates");
});

it("shows an advertised HTTPS address in a browser", async () => {
  await using screen = await render(
    <TailscaleHttpsSettingsRow httpsUrl="https://fixture.tailnet.ts.net/" />,
  );
  await expect.element(screen.getByText("https://fixture.tailnet.ts.net/")).toBeInTheDocument();
  await expect.element(screen.getByText(/t3 pair --tailscale/)).not.toBeInTheDocument();
  await expect.element(screen.getByRole("switch")).not.toBeInTheDocument();
});

it("allows desktop setup before endpoint discovery", async () => {
  const onCheckedChange = vi.fn();
  await using screen = await render(
    <TailscaleHttpsSettingsRow desktop={{ enabled: false, updating: false, onCheckedChange }} />,
  );
  await userEvent.click(screen.getByRole("switch", { name: "Enable Tailscale HTTPS" }));
  expect(onCheckedChange).toHaveBeenCalledExactlyOnceWith(true);
});

it("lets the desktop turn Serve off when HTTPS verification failed", async () => {
  const onCheckedChange = vi.fn();
  await using screen = await render(
    <TailscaleHttpsSettingsRow desktop={{ enabled: true, updating: false, onCheckedChange }} />,
  );
  await expect.element(screen.getByText(/could not verify its HTTPS address/)).toBeInTheDocument();
  const toggle = screen.getByRole("switch", { name: "Enable Tailscale HTTPS" });
  await expect.element(toggle).toBeChecked();
  await userEvent.click(toggle);
  expect(onCheckedChange).toHaveBeenCalledExactlyOnceWith(false);
});

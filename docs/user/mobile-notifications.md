# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Choose which threads reach your phone

Each host has its own filter, next to **Publish agent activity** in **Settings → Sharing & access**. It applies to every phone and tablet linked to that host, and to push alerts, Live Activities, ongoing notifications and widgets together.

- **All threads** publishes every thread. A host that has never set a filter uses this.
- **Selected threads** publishes only the threads you pick. **Chief only** fills the selection with the host's current Chief thread. It does not follow a later change of Chief.
- **None** publishes nothing, while **Publish agent activity** stays on.

To hear only from Chief, set **Selected threads → Chief only** on the host where Chief runs, and **None** on every other host.

When a filter removes a thread, its Live Activity or ongoing notification updates to the threads that remain, and ends when none remain. The iOS widget can keep showing a removed thread until it next refreshes.

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.

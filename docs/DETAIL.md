# Desktop Pet

Desktop Pet (`dsh-pet-chat`) is a DeepSeek Harness Web plugin for Windows. It draws a configurable character in a transparent, always-on-top window that never activates itself. The window reports chat attention without taking focus from fullscreen apps or running games.

## What it does

- Watches host session events and turns five conditions into attention signals: a finished turn, an agent question (`ask_user_question`), an approval request, an error, and a timed-out question that is waiting for a reply.
- Renders the character through a separate PowerShell + WPF process (`overlay/overlay.ps1`) driven by a JSONL protocol. The host pre-starts it on activation when `prestart` is enabled; with `prestart = false` it starts on the first show or **Show test**.
- Suppresses a signal while its session is visible and focused in an active DSH Web tab, using a heartbeat that carries the session id from the browser.
- Lets you configure the size, corner, monitor, margin, click behavior, dismiss rules, repeat limits, queue limits, and per-signal picture bindings.
- Lets you upload pictures in **Settings → Desktop Pet**, attach them to signal types, preview them, show a test character, and manage active signals manually.

## Setup

1. Install the bundle from **Plugins → Add plugin** with the package directory.
2. Open **Settings → Desktop Pet** and enable the plugin if needed.
3. Under **Pictures → Upload pictures**, select 1–50 PNG, JPEG, or GIF files. Keep the panel open while they upload. Limits per file: 10 MiB, 4096×4096, GIF ≤ 300 frames and a 64M total decoded-pixel budget. Sprite sheets are single-row sheets: `frameWidth × frameCount ≤ image width`, `frameHeight ≤ image height`, `fps` 1–60.
4. Optionally attach pictures to `finished`, `question`, `approval`, `error`, and `waiting`. Without a binding, the built-in placeholder is used.

## Upload results

The panel sends one file at a time and shows progress by file. Selecting more than 50 files sends none. A rejected file does not stop the remaining uploads. Expand the summary to see filenames, duplicates, and reasons for failures. **Unconfirmed** means that the panel could not verify the outcome; the server may have saved the file before the connection failed.

Retrying sends all selected files again. Identical content keeps the original name and does not create another copy. Different images can share a filename. Closing the panel stops the remaining uploads but does not roll back saved files.

## Behavior notes

- Pending approvals and questions are blocking: they stay visible until they are resolved or you clear them manually in the settings **Check** section. They do not time out and are not dropped from the queue. Blocking shows are never hidden by a click on the character.
- Non-blocking signals (`finished`, `error`, `waiting`) can auto-hide, repeat up to `maxRepeats`, and expire from the queue after `queueTtlSeconds`.
- Clicking is disabled by default. When `clickable` is on, only opaque pixels accept the click. Clicking a finished or error signal acknowledges it by default (`clickAck`); clicking an approval or question only opens its session and leaves the character visible until the request is resolved. Clicking a waiting signal hides the window but keeps the signal active.
- The overlay does not activate its window. A brief topmost window may still be covered by another topmost window or by an exclusive-fullscreen app; that is expected Windows behavior.
- The overlay is per-monitor DPI aware (PMv2). `size` and `margin` are DIPs; the character is positioned from the monitor's physical working area and then converted to WPF DIPs on the selected monitor, so it sits in the chosen corner at 100%, 125%, 150% scaling and on secondary monitors.
- The character runs only on Windows. A machine with PowerShell restricted by policy (Constrained Language Mode, AppLocker, or a group policy) reports the overlay as unavailable instead of restarting it repeatedly.
- Session-click URLs use `openUrlTemplate`; `{sessionId}` is substituted URL-encoded. Only `http` and `https` URLs to a trusted host are accepted. With no template, the click opens the DSH Web root.

## Restoration after a plugin or host restart

At activation the plugin restores still-answerable questions from the session log:

- **Questions** are restored always, independent of `restoreMax`, and without the 300 ms show debounce. The installed `userQuestions` projection is authoritative for timed (`pending: true`) calls; the plugin additionally folds the committed session log so open questions from the blocking `ask_user_question` schema shipped in the default presets are not lost, and so questions executed through PTC (`run_code`) are covered.
- **Waiting** (a question whose tool result carried `pending: true` or whose outcome was unknown) is restored for fresh calls only (age ≤ 24 h, measured from the closing event), newest first, at most `restoreMax` per session. `restoreMax = 0` restores no waiting items.
- **Approvals** are process-local in DSH: after a crash the pending request no longer exists, even though the log keeps an unclosed `approval/asked`. Such an orphan is **not** restored as a blocking signal (it would be unanswerable and a false alarm). The plugin restores an approval only when the live runtime confirms it (an active, running agent for the session with an open turn); otherwise the count is written to the host log.
- Historical `finished`, closed approvals and answered questions are never replayed.

## Security notes

- All plugin HTTP routes live under `/api/desktop-pet/*` and are fenced by the host Connection's `/api` trust check. Mutating requests additionally require the `x-desktop-pet: 1` header, which a cross-site page cannot forge.
- Asset listing is `GET /api/desktop-pet/assets`; the multipart upload is `POST /api/desktop-pet/assets/upload`. They are separate routes because DSH 0.2.2-rc.5's Connection bridge chooses the body mode per path and applies it to every method of the route (a streaming GET throws before the handler runs).
- The panel loads previews as they approach the viewport and releases their blob URLs when they scroll away. The asset route admits same-origin requests (`Sec-Fetch-Site: same-origin`/`none`) or requests carrying the panel header, and replies with `X-Content-Type-Options: nosniff` and `Cache-Control: private, max-age=31536000, immutable`.
- `openUrl` is validated by the host with the WHATWG URL parser: only `http`/`https`, no userinfo, no control or whitespace characters. Local/listener hosts and hosts passed via `--trusted-host` are trusted; any other host is accepted only after you explicitly confirm it for the exact template text in the panel. The confirmation marker is stored server-side and never taken from the browser for free. The template is re-validated at activation; the panel state view exposes the resulting `templateStatus` (`empty`, `local`, `trusted`, `confirmed`, `unconfirmed`).
- The overlay only checks the scheme of an `openUrl` command as a second line of defence and performs the open with `UseShellExecute` (no shell command strings). If opening fails, the window stays visible.

## Limitations

- Windows only; no macOS or Linux overlay.
- One character per host. WebP and APNG are not accepted; multi-row sprite sheets are not supported.
- No keyboard dismissal or screen-reader semantics for the character window.
- If you run DSH as a service in a non-interactive session, the overlay cannot draw on your desktop and reports an environment error.
- Approvals that were pending before a host crash cannot be answered after restart (DSH does not re-issue them); the plugin therefore does not show them as blocking.
- The panel polls host state every 3 s; the host also advances queue TTL, rotation, re-show cadence and presence expiry on a 1 s timer even without new events.
- This build registers its routes through the Connection Fetch API, so it relies on that API being present; if Connection is absent the routes are not registered and the panel cannot reach the host.
- Compatibility with DSH 0.2.2-rc.5: that Connection bridge picks a route's body mode by path and applies its single `requestBody` value to every listed method, so a streaming route cannot also list `GET`. Asset listing is therefore `GET /api/desktop-pet/assets` (buffered) and the multipart upload is a separate `POST /api/desktop-pet/assets/upload` (streaming). On newer DSH versions both forms work; the split is kept for the stable 0.2.2-rc.5 host.
- The plugin's client bundle relies on `window.__ModuleLoader__` and the `settings.section` slot API present in DSH 0.2.2-rc.5 and later.

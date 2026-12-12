# herdr-mise

See which [Herdr](https://github.com/herdrdev/herdr) agent needs you, then go
straight to its pane. Each cook is a local coding agent. A cook at the pass is
blocked. Mise shows the pane and how long the cook has been waiting.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/herdr-mise-hero-poster.png">
  <img alt="herdr-mise in 30 seconds: a demo kitchen of AI coding agents working, idling, and getting blocked; a cook ringing the bell; station details with the exact pane; workspace scope; the freezer of ended sessions; the observed-time recap; the terminal UI; and installation" src="docs/assets/herdr-mise-hero.gif">
</picture>

[Try the sample kitchen](https://herdr-mise.s11a.com/) ·
[Watch the walkthrough](docs/assets/herdr-mise-product-demo.mp4) ·
[Jump to installation](#quick-start)

## Quick start

Already using Herdr? Run these commands in a Herdr workspace.

```sh
herdr plugin install funsaized/herdr-mise
herdr plugin action invoke open --plugin mise.kitchen
```

New to Herdr? [Install Herdr](https://github.com/herdrdev/herdr#install)
(`brew install herdr` on Homebrew), then start it with `herdr`.

For a standalone install, use Homebrew or the
[installer](docs/operations.md#standalone-installer) for
[v0.8.0](https://github.com/funsaized/herdr-mise/releases/tag/v0.8.0).

```sh
brew install funsaized/tap/herdr-mise
herdr-mise --tui
```

## Browser UI

The plugin and `herdr-mise --tui` also serve <http://127.0.0.1:8686>.
If the terminal reports a busy web port, [choose a free port](docs/operations.md#first-live-connection).
Run `herdr-mise` for the browser alone.

1. Click the blocked count or press `B` to find the next waiting cook.
2. Press `Enter` or click a cook to inspect the workspace and copy its pane ID.
3. Switch to Herdr to see the request and respond there.

**Freezer** keeps ended sessions. **Recap** shows time observed by this view.
Blocked time alone cannot tell you why an agent waited.

## Terminal UI

Press `b` for the next blocked cook, `w` to cycle workspaces, `a` for all,
and `?` for the keys. Small terminals switch to a table.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/herdr-mise-tui-demo-poster.png">
  <img alt="herdr-mise --tui in 30 seconds: six demo cooks in the terminal kitchen; b jumps to Claude blocked at the pass; Tab walks the stations; ? lists every key; R recaps observed time blocked; w focuses one workspace; f opens the walk-in freezer of ended sessions; Esc returns to the kitchen" src="docs/assets/herdr-mise-tui-demo.gif">
</picture>

[MP4](docs/assets/herdr-mise-tui-demo.mp4) ·
[WebM](docs/assets/herdr-mise-tui-demo.webm) ·
[captions](docs/assets/herdr-mise-tui-demo.vtt) ·
[Compare the two views](docs/tui-scene-parity.md)

## Connecting to Herdr

| What you see       | What to do                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Live               | These are your agents. Check the workspace filter if a cook is missing.                                                          |
| Waiting for agents | Herdr is connected. Start an agent in Herdr.                                                                                     |
| Demo service       | These are examples. On your machine, open **Help** or run `herdr-mise --diagnostic`. The online playground always uses examples. |
| Disconnected       | Treat the last view as stale. Mise retries automatically.                                                                        |

[First live connection](docs/operations.md#first-live-connection) ·
[Socket troubleshooting](docs/operations.md#herdr-socket-unavailable) ·
[Unsupported protocol](docs/operations.md#herdr-protocol-not-supported)

### Herdr compatibility

Mise checks Herdr’s snapshot protocol. These are the
[tested releases and fixtures](compatibility/herdr.json).

<!-- herdr-compatibility:start -->

| Herdr release                | Snapshot protocol |
| ---------------------------- | ----------------- |
| `0.7.5`                      | `17`              |
| `0.8.0`                      | `19`              |
| `0.8.2`                      | `20`              |
| `0.8.2 (development commit)` | `21`              |
| `0.9.0`                      | `22`              |

<!-- herdr-compatibility:end -->

## Security and limitations

Mise is an independent, read-only community plugin. It reads local Herdr
metadata over a Unix socket. It cannot read agent output, approve requests,
send prompts or stop sessions. There is no telemetry.

The server listens on `127.0.0.1`. `HERDR_MISE_PORT` changes the port.
The WebSocket checks browser origins. Read the
[proxy guidance](docs/operations.md#remote-viewing-through-a-personal-reverse-proxy)
before sharing access.

Release archives cover macOS (`aarch64-apple-darwin`, `x86_64-apple-darwin`)
and Linux (`x86_64-unknown-linux-gnu`, Ubuntu 24.04 with glibc 2.39).
Older glibc, musl, Windows, and Linux ARM are not claimed supported.

[Operations](docs/operations.md) · [Architecture](docs/architecture.md) ·
[Contributing](CONTRIBUTING.md) · [Releases](docs/releasing.md) ·
[Media](docs/product-demo.md) · [Security](SECURITY.md)

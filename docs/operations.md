# Running Mise

[Install](#installation) · [Connect](#first-live-connection) ·
[Troubleshoot](#cli-diagnostic) · [Proxy](#remote-viewing-through-a-personal-reverse-proxy) ·
[Preview](#visual-playground) · [Measure](#performance)

## Installation

Use the plugin to open the kitchen inside Herdr. It needs Git, curl, tar and
either `shasum` or `sha256sum`. See [supported platforms](#run-the-release-archive).

```sh
herdr plugin install funsaized/herdr-mise
herdr plugin action invoke open --plugin mise.kitchen
```

Rerun the install command to update. Inspect `herdr plugin log list` if it fails.
To uninstall, run `herdr plugin uninstall mise.kitchen`.

### Standalone installer

For a shell command independent of the Herdr plugin, run
`brew install funsaized/tap/herdr-mise`. Homebrew also installs Herdr.
Use `brew upgrade herdr-mise` or `brew uninstall herdr-mise` for maintenance.

The standalone script checks the release archive and installs without sudo
or shell configuration changes. Inspect [install.sh](../install.sh) before use.

```sh
curl -fsSL https://raw.githubusercontent.com/funsaized/herdr-mise/main/install.sh | sh
```

The launcher lives in `${XDG_BIN_HOME:-$HOME/.local/bin}`. Put that directory
on `PATH`. Rerun the script to update. Older versions stay in
`${XDG_DATA_HOME:-$HOME/.local/share}/herdr-mise`. Set `HERDR_MISE_BIN_DIR`
or `HERDR_MISE_DATA_HOME` to override the corresponding parent directory.

For rollback, point the `current` symlink there at an installed version.
To uninstall, remove only the launcher symlink and that installation directory.
Site data such as preferences can remain in your browser.

### Build and run from source

After [setup](../CONTRIBUTING.md), run `npm run bundle` and then
`./target/release/herdr-mise`. Rebuild after editing the browser. The binary
embeds `client/dist/` at compile time. Linking this checkout as a plugin
still uses the pinned release through the plugin installer.

### Run the release archive

The current pinned public stable distribution is the GitHub release
[v0.8.0](https://github.com/funsaized/herdr-mise/releases/tag/v0.8.0).
The plugin and standalone installers in this checkout both target `v0.8.0`.
When preparing a later release, coordinate merge, tag, and publication so main
is not left pinned to an unavailable release; see
[Release operations](releasing.md).
Matching `v*` tags are classified as prerelease or stable under the fail-closed
process in [Release operations](releasing.md). Each asset pair is:

```text
herdr-mise-v<VERSION>-<TARGET>.tar.gz
herdr-mise-v<VERSION>-<TARGET>.tar.gz.sha256
```

Targets:

| Platform            | `TARGET`                   |
| ------------------- | -------------------------- |
| macOS Apple Silicon | `aarch64-apple-darwin`     |
| macOS Intel         | `x86_64-apple-darwin`      |
| Linux x86_64        | `x86_64-unknown-linux-gnu` |

Linux uses the Ubuntu 24.04 / glibc 2.39 baseline. Older glibc, musl, Windows,
and Linux ARM are not claimed supported.

Choose `TARGET` for your platform and run this in an empty directory.

```sh
TAG=v0.8.0
TARGET=aarch64-apple-darwin   # or x86_64-apple-darwin / x86_64-unknown-linux-gnu
BASE=herdr-mise-${TAG}-${TARGET}
URL=https://github.com/funsaized/herdr-mise/releases/download/${TAG}

curl -fsSL -O "$URL/$BASE.tar.gz" -O "$URL/$BASE.tar.gz.sha256" \
  && {
    if command -v shasum >/dev/null 2>&1; then
      shasum -a 256 -c "$BASE.tar.gz.sha256"
    else
      sha256sum -c "$BASE.tar.gz.sha256"
    fi
  } \
  && tar -xzf "$BASE.tar.gz" \
  && ./herdr-mise
# open http://127.0.0.1:8686
```

The archive contains the executable, `LICENSE` and `THIRD_PARTY_NOTICES.txt`.

### Verifying an archive

From the directory that holds both files:

```sh
# macOS
shasum -a 256 -c herdr-mise-v0.8.0-aarch64-apple-darwin.tar.gz.sha256

# Linux
sha256sum -c herdr-mise-v0.8.0-x86_64-unknown-linux-gnu.tar.gz.sha256
```

The sidecar is written next to the archive and names the archive basename
only. The release workflow verifies checksums before upload and again after
public download. End-to-end local verification of a packaged archive:

```sh
sh scripts/verify-release-artifact.sh dist/herdr-mise-v0.8.0-aarch64-apple-darwin.tar.gz
# optional on a signed macOS binary after extract:
# VERIFY_CODESIGN=1 sh scripts/verify-release-artifact.sh path/to/archive.tar.gz
```

For packaging, signing and publication see [Releases](releasing.md).

## Local run

### First live connection

Start `herdr` and open the plugin, or run `herdr-mise --tui`. For just the
browser, run `herdr-mise`. Open <http://127.0.0.1:8686> when the server is
listening. With `--tui`, the terminal can still run if the port is busy.
Set `HERDR_MISE_PORT` to an unused port from 1024 to 65535 to run both.

1. **Demo service** shows examples. Open **Help** for the local source problem.
   The [online preview](https://herdr-mise.s11a.com/) always uses samples.
2. **Waiting for agents** means Herdr is connected. Start an agent there.
3. **Live** shows your agents. Check the workspace filter if one is missing.
4. **Disconnected** means the last roster may be stale. Wait for recovery
   or check which connection failed below.

### CLI diagnostic

Run `herdr-mise --diagnostic` with the same environment as the service.
For plugin installs, run the following from the installed plugin directory.

```sh
./target/herdr-plugin/herdr-mise/current/bin/herdr-mise --diagnostic
```

The command tries one snapshot for up to two seconds. Read `source_status`
even if the command succeeds. `http_address` shows the configured address.
The diagnostic never starts the server. You can share its four fields,
including `version` and `supported_protocols`, without sharing raw snapshots.

### Herdr socket unavailable

Mise selects the first nonempty setting below. A wrong override prevents
discovery through the other locations.

| Setting             | Socket                              |
| ------------------- | ----------------------------------- |
| `HERDR_SOCKET_PATH` | The exact path you supplied         |
| `XDG_CONFIG_HOME`   | `$XDG_CONFIG_HOME/herdr/herdr.sock` |
| `HOME`              | `$HOME/.config/herdr/herdr.sock`    |
| None                | `./.config/herdr/herdr.sock`        |

For `unavailableSocket`, check that Herdr is running under the same user.
Correct or unset `HERDR_SOCKET_PATH` and restart Mise after changing its
environment. For `timeout`, check whether Herdr responds, then repeat the probe.

### Herdr protocol not supported

For `unsupportedProtocol`, compare the observed number to this table. Use
a tested Herdr release or update Mise. Other releases on the same protocol
may work. `incompatibleResponse` means Mise could not use the response.

<!-- herdr-compatibility:start -->

| Herdr release                | Snapshot protocol |
| ---------------------------- | ----------------- |
| `0.7.5`                      | `17`              |
| `0.8.0`                      | `19`              |
| `0.8.2`                      | `20`              |
| `0.8.2 (development commit)` | `21`              |
| `0.9.0`                      | `22`              |

<!-- herdr-compatibility:end -->

#### Maintaining Herdr support

[compatibility/herdr.json](../compatibility/herdr.json) pins the tested
commits. Weekly discovery suggests candidates. Inspect an immutable commit,
add a sanitized fictional fixture and adapter tests, and update the manifest
and both marked tables together. Keep coverage through deprecation. Remove
a claim and its fixture together. Run `npm run check:herdr-compatibility`.

## Source-loss and recovery semantics

Mise waits for the first socket check (up to two seconds) before showing
sample cooks. If it fails, Mise retries from 250 ms up to every four seconds
and replaces the entire demo roster when Herdr connects. After going
live, three consecutive source errors mark the old roster stale. A fresh
snapshot restores service. Sample cooks never take over a live kitchen.

If **Mise** is unreachable, check the process, port and proxy. The browser
treats a silent connection as lost after 2.9 seconds and retries. For an
incompatible browser feed, restart the current binary and reload the page.
If the **Herdr** connection failed, run the [diagnostic](#cli-diagnostic).
Use `q` in the TUI or Ctrl+C in the server to stop Mise.

## Remote viewing through a personal reverse proxy

Mise binds to `127.0.0.1` and has no authentication. Anyone with access can
see agent metadata. Keep it private. Require authentication and transport
security at the proxy and forward WebSocket upgrades on `/ws`.

By default the server accepts browser origins `http://127.0.0.1:<port>` and
`http://localhost:<port>` for the configured port. If the HTML loads but
`/ws` returns 403, check the origin. For a private proxy, explicitly allow
the exact browser origin.

```sh
HERDR_MISE_EXTRA_ORIGINS=https://mise.example.com herdr-mise
```

Separate multiple origins with commas. Omit paths, wildcards and trailing
slashes. Invalid entries fail at startup. The origin check does not protect
against clients that send no Origin header.

## Browser attention

The live tab title and icon flag blocked work across all workspaces, even
when the kitchen is filtered. Sample and stale counts do not trigger live
alerts. In **Settings**, the service bell sounds once when cooks block
together and again at each reminder. After a reload, click or press a key
to let the browser play audio. Reminders start when this view observes
a wait, even if the cook was already blocked.

Desktop notifications show only counts and stages while the tab is hidden.
Each opted-in tab can notify. The browser may suppress them.

## Service recap

Open **Recap** in the browser or press `R` in the terminal. Each view measures
only what it saw. Choose a workspace in Recap without changing the kitchen.

- **Blocked** measures time in that state. It cannot tell what caused a wait.
- **Plated** counts entries into Done. **86’d** counts explicit endings.
- Live totals are provisional. A gap can subtract time since the last
  confirmed observation, including a quiet interval. Reconnecting keeps
  earlier observations. Nothing fills in the gap.
- Each view keeps up to 4,096 closed observations plus the current roster
  in memory. Going from demo to live or restarting the view clears them.

## Visual playground

Run `npm run dev:visual` and open the local URL it prints. On small screens
use **Preview** to open the scene and cook selectors. **Replay demo** restarts
the same scene. This playground works without Herdr. For a standalone preview,
`npm run build -- --mode visual` writes `client/dist-visual/`. The static
build handles `/ws` locally and refuses other WebSocket connections. Only
the development build passes through the Vite update connection.

### Query contract

Try `/?preset=blocked&agents=1&theme=light`. These options apply to preview
builds. Running plain Vite by itself supplies neither Herdr nor demo data.

| Parameter | Values                                                              | Default |
| --------- | ------------------------------------------------------------------- | ------- |
| `preset`  | `idle`, `working`, `blocked`, `done`, `ended`, `mixed`, `attention` | `mixed` |
| `agents`  | 0–12 in the selector, up to 50 by URL                               | 6       |
| `theme`   | `light` or `dinner`                                                 | `light` |

### Keyboard and motion

Press `B` to walk blocked stations, `Enter` to inspect one, and `Esc` to
return. Tab through the pane ID and Copy button. A long ID scrolls with
the arrow keys and copies in full. Check focus when a selected cook ends
and after closing a panel. Confirm the blocked indicator is legible without
color. With reduced motion on, look for a stable scene that still reacts
to changes. Verify announcements with a screen reader on the target OS.
Browser tests can check focus and text, but cannot certify speech.

In the terminal, `?` lists keys. Set `NO_COLOR=1` for monochrome or
`HERDR_MISE_REDUCED_MOTION=1` to reduce animation.

## Performance

Add `?stats` or press `S` for browser diagnostics. After building the release,
`npm run measure:server` samples 12 demo agents after three seconds. The
limits are 50 MiB resident memory and 1% of one core. `npm run measure:tui --
--verify` checks keys and updates, then measures four profiles at 120×42 and
79×23. Unset `NO_COLOR` to include the animated kitchen. `npm run perf` checks the
browser against a sample feed. Event-to-frame timing begins in the browser,
after transport. Inspect screenshot differences before updating a baseline.

### Release endurance profile

`npm run perf:endurance` builds the embedded binary, then runs Chromium for
480 minutes against a sanitized Herdr fixture. It varies 30 or 60 agents and
one or three tabs, verifies tab visibility, changes the roster and interrupts
the source. Results go to `perf/artifacts/`. Use the same hardware, browser,
OS and graphics setup for both runs. Record host sleep or other disruptions.

```sh
# Short integration run
HERDR_MISE_ENDURANCE_DURATION_MINUTES=8 npm run perf:endurance
# Negative control against the eight-minute summary, expected to fail
HERDR_MISE_ENDURANCE_DURATION_MINUTES=8 HERDR_MISE_ENDURANCE_INJECT_LEAK=1 \
  HERDR_MISE_ENDURANCE_BASELINE=/absolute/path/to/short-summary.json npm run perf:endurance
# Full comparison against a separate 480-minute summary
HERDR_MISE_ENDURANCE_BASELINE=/absolute/path/to/full-summary.json npm run perf:endurance
```

Only the full duration counts as all-day evidence. Synthetic activity cannot
measure an actual Herdr daemon’s capacity or GPU use.

## Supply-chain checks

See [local verification](local-verification.md) for the product checks.
The repository pins external actions by commit. Dependabot groups routine
updates weekly. GitHub also checks CodeQL, dependency review, RustSec and
Gitleaks. For local advisory and full-history checks in a complete clone, run

```sh
cargo install cargo-audit --version 0.22.2 --locked
cargo audit --file Cargo.lock --deny warnings
gitleaks git --config .gitleaks.toml --redact .
```

Hosted secret scanning covers the event’s commit range. Keep findings
redacted. The sole Gitleaks exception targets the standard WebSocket example
nonce in `server/src/service.rs`. If a RustSec advisory is inapplicable,
document its exact ID, dependency path, reason, owner and review date in
`.cargo/audit.toml`. Revisit the exception when the dependency path changes.

# Contributing to herdr-mise

Start with an [accepted issue](https://github.com/funsaized/herdr-mise/issues)
or the [good first issues](https://github.com/funsaized/herdr-mise/issues?q=is%3Aissue%20state%3Aopen%20label%3A%22good%20first%20issue%22).
Mise is a read-only view. Keep decisions in the issue or pull request and
use [the architecture guide](docs/architecture.md) to find the relevant layer.

## Setup

Use Node 22+ and the [pinned Rust toolchain](rust-toolchain.toml) with
rustfmt and Clippy. Rerun both installs after lockfile changes.

```sh
npm ci
npm ci --prefix client
npm run doctor
```

## Try one change

**Browser.** Run `npm run dev:visual` and open
[one blocked cook](http://localhost:8686/?preset=blocked&agents=1&theme=light).
Check that you can still spot the wait without color and reach the cook with
the keyboard. See [preview options](docs/operations.md#query-contract).
After [installing browsers](docs/local-verification.md), run

```sh
npm run test:visual -- visual-matrix.spec.ts --grep "blocked x 1 renders every station"
```

**Herdr to terminal.** Follow the [protocol 20 fixture](server/tests/fixtures/snapshot-herdr-0.8.2-p20.json)
through `adapter.rs`, `feed.rs` and `tui/state.rs` to `tui/view.rs`. Keep
fixtures fictional and change them only with corresponding upstream evidence.

```sh
cargo test -p herdr-mise-server real_herdr_snapshot_drives_keyboard_inspection_lifecycle
npm run check:herdr-compatibility
```

## Before opening a PR

Run `npm run verify`. Check [what runs locally and on GitHub](docs/local-verification.md).
Use a branch based on current `main`. Review the logs for the latest PR head.
For an agent session, see [AGENTS.md](AGENTS.md). [Media work](docs/product-demo.md)
is optional.

For a [bug report](https://github.com/funsaized/herdr-mise/issues/new?template=bug_report.md)
include a preview URL or a sanitized reproduction. Report vulnerabilities
through [SECURITY.md](SECURITY.md).

# herdr-mise

Help someone spot the waiting cook and find the right Herdr pane at a glance.
Mise is read-only. Never approve, prompt, kill or control sessions, or read
their output. Keep real, sample, disconnected and connected-empty views distinct.

## Working agreement

- Start from the user’s task or an accepted issue. Inspect callers and the
  relevant source. Fix the cause with the smallest change. Protect unrelated work.
- Use repository tools and ordinary branches. Keep scope and review in issues
  and PRs. CI logs record the run.
- Herdr normalization lives in `server/src/adapter.rs`, shared state in `feed.rs`,
  transport in `service.rs`. Preserve terminal identity, resource bounds,
  loopback binding and WebSocket Origin checks.
- React owns controls and accessibility, Pixi the scene and animation. Keep
  tokens in `client/src/theme/` and `server/src/tui/theme.rs`. Pair color with
  text or shape for blocked cooks and respect reduced motion.
- Keep protocol facts in `protocol/` and compatibility pins and sanitized
  fixture references in `compatibility/herdr.json`.

## Verification

Follow [setup](CONTRIBUTING.md#setup) and [verification](docs/local-verification.md).
Use Herdr fixtures across the adapter, Feed, WebSocket and TUI. Exercise browser
interactions with Testing Library or Playwright. Confirm focused tests ran.
Run one build or test at a time per checkout. `npm run verify` covers fallback
assets before embedding the browser. [Media](docs/product-demo.md) is opt-in.

Report commands, results, blockers and retained failure paths. Run unaffected
checks when blocked. Distinguish fixture and skipped results from live evidence.
Clean up only task-owned files and processes. Preserve ignored local state.

Every ready PR needs native verification and trusted status on the current head.
CI policy changes require an owner-authored same-repository PR. Merge only with
passing required checks and user authorization. Publishing is separate.

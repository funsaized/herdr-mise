# Feed v1 observation semantics

[Schema](schema/agent-state-event.v1.schema.json) · [Examples](fixtures/) ·
[Rust](../server/src/protocol.rs) · [TypeScript](generated/agent-state-event.ts)

## Which cook is this?

- `id` is the stable Herdr `terminal_id`. A move can change `paneId` and
  `workspace` without changing the cook. Inspect the cook for the full locator.
  Browser clients request `/ws?paneId=1`. The legacy `/ws` omits `paneId` and
  `agentKind` so an already open older client can still read the feed.
- `agentKind` comes from the trimmed Herdr `agent` field when available.
  The display name, session and model cannot establish the kind.
- `workspaceId` identifies a workspace. `workspace` is its label. The optional
  `workspaces` catalog includes empty workspaces. Each view starts at All.
  Labels and Herdr focus never choose a scope.
- Two waits can start together. Both views order them by terminal ID in
  Unicode code point order. Each ended visit gets its own local key so
  reusing the terminal ID keeps previous visits intact.

## What did Herdr report?

- `stateKnown: false` means **Unknown**. The cook stands at prep. The freezer
  also preserves Unknown when that was the last observation.
- `ticketsAvailable: false` means unavailable. With `true`, zero really is
  zero. Older records without the flag only establish nonzero counts.
  Live Herdr snapshots lack ticket counts. The demo supplies sample counts.
- `runtimeMs` starts when this Mise process first sees the terminal. Departure
  or restart resets it. `stateEnteredAt` marks a state observation by Mise.
  Neither measures the upstream session’s age.

A state or knownness change starts a new period. For the same terminal in
the same state, the adapter compares consecutive Herdr `state_change_seq`
values. An increase marks a new period at receipt. It tells us neither the
intermediate states nor their timing. Equality or a decrease keeps the period.
Every value becomes the next baseline. A missing value clears it.
Herdr `revision` is unrelated. Neither counter leaves the adapter. Polling
can miss an exit and replacement entirely between snapshots.

## When to trust a frame

The adapter accepts at most 4 MiB per newline-delimited response. It rejects
blank, oversized or duplicate terminal IDs and invalid pane locators before
changing observation history. A locator can repeat. Mise can shorten
display names and labels. It keeps identifiers intact. The normalized
roster must fit a 4,194,304 UTF-16 unit browser frame, including 512
units reserved for the envelope and a possible source diagnostic.

The [browser decoder](../client/src/state/feed-decoder.ts) checks the full
event, including unique IDs, usable timestamps, safe integers, up to 4096
agents and workspaces each, and up to 4096 UTF-16 units per string.
A rejected state event closes the socket. On reconnect, the browser waits
up to 2.9 seconds for a snapshot. Deltas and heartbeats cannot extend
that deadline. A second rejection before a valid snapshot signals an
incompatible browser feed.

Browser history starts on page load and keeps up to 256 observations per
cook. A disconnect opens a gap at the last valid frame. Recovery starts a
new observation even if the state is unchanged. This history covers only
what the browser saw.

## Local service recap

Each view measures what it saw from local receipt times. Changing between
demo and live resets the recap. Reconnecting or switching workspaces keeps it.

The first blocked or done observation counts once, with no time backdated.
A newer `stateEnteredAt` marks another occurrence, even in the same state.
Replays, metric changes and recovery add none. An explicit `ended` record
in a delta or snapshot counts as 86’d. Live departures have no current pane.
A missing ID alone cannot establish an ending. Unknown contributes no working
or blocked time.

Each view keeps up to 4096 closed observations plus its current roster.
Medians, longest waits and counts cover that window. Moving workspaces
splits time at receipt. Missing workspace identity gets its own scope.

Open waits are provisional. A live source error, disconnect or lagging
terminal excludes time since the last healthy state update. A heartbeat
alone cannot establish that Herdr is healthy. If the third failed poll
reveals the outage late, displayed time can go down. That conservative
cutoff can lose some healthy time. Interrupted or evicted periods are
marked partial. The browser history above uses a separate gap boundary.

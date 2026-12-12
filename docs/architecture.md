# How Mise knows who is waiting

One local process observes Herdr. Both views start with the same roster.
Filtering, inspection, animation and time observed belong to the view.

```text
Herdr Unix socket
  events.subscribe ─► fetch sooner
  session.snapshot ─► Normalizer ─► Feed ◄─ local demo if startup fails
                                     ├─► AgentTable ─► terminal
                                     └─► /ws ─► AgentStore ─┬─► React controls
                                                            └─► Pixi kitchen
```

Mise reads agent metadata. The product has no path to approve, prompt, stop
a session or inspect its output. The person goes back to Herdr to respond.

## From Herdr to one roster

1. [Discovery](../server/src/discovery.rs) picks a local socket. The
   [adapter](../server/src/adapter.rs) validates each complete snapshot before
   committing observation history. See [supported releases](operations.md#herdr-protocol-not-supported)
   and [observation semantics](../protocol/README.md).
2. The [Feed](../server/src/feed.rs) checks once a second while live. A Herdr
   event can wake it sooner. Only one fetch runs at once and at most one wakeup
   waits. Periodic checks continue when the event subscription goes quiet.
3. The stable key is the terminal ID. A different pane or workspace changes
   where to find a cook. A state change or new observed period changes how
   long the cook has waited. Both update subscribers immediately.
4. Only progress and session counters can wait. The Feed remembers which
   IDs changed and sends their latest values every 1.25 seconds. A large
   group travels together in a snapshot. Even replacing the entire roster
   in one poll fits the 256-event buffer.
5. A subscriber gets the roster and its place in the stream under one read
   lock. If it falls behind, it starts again with a fresh pair.

### A cook moves, leaves, then returns

A blocked terminal moving from pane 28 to pane 32 still has one wait. A
workspace change splits time between workspaces. If the terminal disappears
from a valid snapshot, existing subscribers receive an ended record before
the Feed forgets it. Later arrivals see only current agents.

The freezer keeps separate visits even if Herdr reuses an ID. Each view
assigns a local key to an ended visit. An old open summary stays on that
visit when a new cook arrives. Clearing a plated cook only hides a station.
It never manufactures an ending.

## What a source change means

| Observation                                       | What a person sees                                               |
| ------------------------------------------------- | ---------------------------------------------------------------- |
| First check in progress                           | Connecting. HTTP and terminal input are available                |
| Check failed before first connection              | Labeled demo, local reason and automatic retry                   |
| First good snapshot                               | Live roster replaces all examples and their history              |
| Valid snapshot with no agents                     | Connected, waiting for agents                                    |
| Filter has no matches                             | Empty or unavailable workspace, with any blocked count elsewhere |
| Three consecutive Herdr failures after going live | Stale roster, disconnected until a fresh snapshot                |
| Browser loses Mise                                | Disconnected, awaiting a full snapshot on a new connection       |

[Recovery and diagnostics](operations.md#source-loss-and-recovery-semantics)
cover socket discovery, browser startup and protocol failures.

## Two views

**Terminal.** [The terminal loop](../server/src/tui/mod.rs) subscribes
directly to the Feed in `--tui` mode. [AgentTable](../server/src/tui/state.rs)
supplies the scene, compact table, inspector, freezer and recap. The terminal
applies each change in order and paints the burst together. Input changes
only this view. A busy HTTP port need not stop the terminal.

**Browser.** [The service](../server/src/service.rs) serves the embedded
client on loopback. It checks the browser Origin on `/ws`. The socket starts
with a snapshot, then sends typed changes and one-second heartbeats. A write
gets two seconds. A source error snapshot travels before the socket closes.
See [proxy limits](operations.md#remote-viewing-through-a-personal-reverse-proxy).

[The browser connection](../client/src/state/ws-client.ts) validates input
before handing it to [AgentStore](../client/src/state/store.ts). The store
derives the visible roster, blocked order and counts together. React owns
keyboard, focus, accessible station names and panels. [Pixi](../client/src/scene/kitchen-scene.ts)
draws the room and reports geometry for hit testing. Drawing can pause on
a hidden tab without pausing the feed. Reduced motion keeps state changes
visible without continuous animation.

Both views count observations locally. A browser opened after the terminal
may show a shorter recap. A heartbeat proves transport activity only.
[Recap semantics](../protocol/README.md#local-service-recap) explain gaps,
moves and retention. See [view differences](tui-scene-parity.md).

## Which build am I testing?

- `npm run bundle` embeds the production browser. Without a client build
  the Rust server supplies a fallback page.
- [Visual preview](operations.md#visual-playground) uses sample events in the
  browser. It exercises presentation without opening a Herdr connection.
- [Product verification](local-verification.md) covers fallback and embedded
  assets separately. Use a sanitized Herdr fixture through a real socket
  when testing a change that crosses these layers.

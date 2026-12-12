# Browser and terminal

Both show the same local Herdr feed. Use either to find the waiting cook,
read the pane ID and return to Herdr. Each view keeps its own selection,
workspace and observation history.

| Task                 | Browser                                             | Terminal                                  |
| -------------------- | --------------------------------------------------- | ----------------------------------------- |
| Find blocked work    | Click the count or press `B`                        | Press `b`                                 |
| Inspect a cook       | Click the cook or focus a station and press `Enter` | `Tab` or `Shift+Tab` to select            |
| Locate the pane      | Copy the full ID in details                         | Read the ID in the inspector              |
| Filter the kitchen   | Choose a workspace in the toolbar                   | `w` cycles workspaces, `a` returns to all |
| Inspect ended visits | Freezer, up to 50 visits                            | `f` then `Tab`, up to 64 visits           |
| Review observed time | Recap, then select a scope                          | `R`, then `w` or `a` and arrows to scroll |
| Return               | `Esc` or click outside a panel                      | `Esc`, `?` for help, `q` to quit          |

## Reading a station

Prep means idle. Fire means working. A cook at the pass is blocked. A plate
means done. **86’d** means the session ended. Unknown cooks stay visible at
prep with an explicit unknown label. A missing ticket count is unavailable.

The blocked queue puts the longest wait first. Counts outside the selected
workspace keep other waits visible. The Freezer keeps ended visits from
all workspaces. Its live count and blocked shortcut follow your filter.
A disconnected view marks its last observation stale.
See [what the numbers mean](../protocol/README.md).

## Where the views differ

The browser has page controls, pointer targets, progress fills, motion
between stations and optional sound and desktop notifications. Its text
controls also expose station names and changes to assistive technology.

The terminal spends its space on names, states, elapsed time and a selection
marker. State changes appear directly. It draws cooks, steam and a bell
when space permits. Small or crowded panes switch to a table. `TERM=dumb`
or `NO_COLOR` also selects the table. Set `HERDR_MISE_REDUCED_MOTION=1` for
less motion or use the browser’s reduced motion preference.

[Browser scene](../client/src/scene/) · [Terminal scene](../server/src/tui/scene/) ·
[Terminal reference frames](../server/tests/goldens/) · [Recording the tour](product-demo.md)

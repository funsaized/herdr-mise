import { useState } from "react";
import {
  freezerNames,
  humanStateWords,
  semanticStateWords,
  semanticStationLabel,
  semanticStationNames,
  type SemanticAgent,
} from "../state/semantic-stations";
import type { BoardEntry, SelectionId } from "../state/store";
import { formatDuration } from "./duration";
import { useClock } from "./use-clock";
import type { PageMetadata } from "../scene/kitchen-scene";

export function SemanticStationControls({
  agents,
  board = [],
  onSelect,
  onFocus,
  fallback = false,
  tooltipAgentId = null,
  page,
  blockedTotal = 0,
  blockedVisible = 0,
  onPreviousPage,
  onNextPage,
}: {
  agents: readonly SemanticAgent[];
  board?: readonly BoardEntry[];
  onFocus?(id: SelectionId): void;
  onSelect(id: SelectionId, element: HTMLButtonElement): void;
  fallback?: boolean;
  tooltipAgentId?: string | null;
  page?: PageMetadata;
  blockedTotal?: number;
  blockedVisible?: number;
  onPreviousPage?(): void;
  onNextPage?(): void;
}) {
  const now = useClock(
      fallback && agents.some((agent) => agent.state === "blocked"),
    ),
    stationNames = semanticStationNames(agents),
    endedNames = freezerNames(board);
  // One tab stop. Remember the last cook when focus leaves the kitchen.
  const [last, setLast] = useState<SelectionId>();
  const present =
    typeof last === "string"
      ? stationNames.has(last)
      : board.some((entry) => entry.id === last);
  const entryId = present ? last : (agents[0]?.id ?? board[0]?.id);
  const focus = (id: SelectionId) => {
    setLast(id);
    onFocus?.(id);
  };
  const stations = (
    <nav
      className={
        fallback ? "stationA11yMirror" : "stationA11yMirror visuallyHidden"
      }
      aria-label="Agent stations"
    >
      {agents.map((agent) => {
        const name = stationNames.get(agent.id) ?? agent.name;
        return (
          <button
            key={agent.id}
            data-agent-id={agent.id}
            tabIndex={agent.id === entryId ? 0 : -1}
            onFocus={() => focus(agent.id)}
            aria-describedby={
              agent.id === tooltipAgentId
                ? `station-tooltip-${encodeURIComponent(agent.id)}`
                : undefined
            }
            aria-label={semanticStationLabel({ ...agent, name })}
            onClick={(event) => onSelect(agent.id, event.currentTarget)}
          >
            {name}
            {fallback && (
              <span>
                {semanticStateWords(agent)}
                {agent.state === "blocked" && agent.stateKnown !== false && (
                  <>
                    {" "}
                    · {formatDuration(now - Date.parse(agent.stateEnteredAt))}
                  </>
                )}
              </span>
            )}
          </button>
        );
      })}
      {board.map((entry, index) => (
        <button
          key={entry.id}
          data-agent-id={entry.sourceId}
          data-lifetime-id={entry.id}
          tabIndex={entry.id === entryId ? 0 : -1}
          onFocus={() => focus(entry.id)}
          aria-label={`${endedNames[index]}, ${humanStateWords.ended}, open details`}
          onClick={(event) => onSelect(entry.id, event.currentTarget)}
        >
          {entry.name}
        </button>
      ))}
    </nav>
  );
  if (fallback)
    return (
      <section className="rendererFallback" aria-label="Agent status list">
        <p role="alert">
          The kitchen graphics could not start. Reload to retry.
        </p>
        {stations}
      </section>
    );
  return (
    <>
      {stations}
      {page && page.pageCount > 1 && (
        <nav className="kitchenPager" aria-label="Kitchen pages">
          <button
            type="button"
            aria-label="Previous"
            disabled={page.pageIndex === 0}
            onClick={onPreviousPage}
          >
            ‹
          </button>
          <div>
            <strong>
              Page {page.pageIndex + 1} of {page.pageCount}
            </strong>
            <span>
              {page.visibleCount} of {page.totalCount} cooks shown
              {blockedTotal > blockedVisible &&
                ` · ${blockedTotal - blockedVisible} blocked off-page`}
            </span>
          </div>
          <button
            type="button"
            aria-label="Next"
            disabled={page.pageIndex === page.pageCount - 1}
            onClick={onNextPage}
          >
            ›
          </button>
        </nav>
      )}
    </>
  );
}

import { useMemo, useState } from "react";
import type { AgentStore } from "../state/store";
import { workspaceLabels } from "../state/semantic-stations";
import { formatDuration } from "./duration";
import { useClock } from "./use-clock";

export function ServiceRecap({ store }: { store: AgentStore }) {
  const snapshot = store.snapshot();
  const [scope, setScope] = useState<string | null | undefined>(
    snapshot.scope?.id ?? null,
  );
  const [page, setPage] = useState(0);
  const now = useClock(
    snapshot.mode !== "disconnected" &&
      (snapshot.mode === "demo" || snapshot.sourceStatus === "connected"),
  );
  const { options, labels, selected, selectedRecap, rows } = useMemo(() => {
    const all = store.recapSummary(null, now);
    const options = all.workspaces;
    const labels = workspaceLabels(options);
    const selected =
      scope === null
        ? -1
        : options.findIndex((option) => option.id === (scope ?? null));
    const selectedRecap = selected < 0 ? all : store.recapSummary(scope, now);
    const rows = selectedRecap.agents.sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
    return {
      labels,
      options,
      selected,
      selectedRecap,
      rows,
    };
    // A roster change can update the recap between clock ticks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, snapshot, scope, now]);
  const mixed = rows.some((row) => !row.partial);
  const pages = Math.max(1, Math.ceil(rows.length / 20));
  const currentPage = Math.min(page, pages - 1);
  const duration = (ms: number | null) =>
    ms === null ? "Unavailable" : formatDuration(ms);
  return (
    <div>
      <div className="recapHeadline">
        <p>
          Observed time blocked:{" "}
          <strong>{duration(selectedRecap.blockedMs)}</strong>
          <small>Sum across cooks. Cause unknown.</small>
        </p>
        <select
          aria-label="Recap workspace"
          value={selected + 1}
          onChange={(event) => {
            const index = event.target.selectedIndex;
            setScope(
              index === 0 ? null : (options[index - 1]?.id ?? undefined),
            );
            setPage(0);
          }}
        >
          <option value={0}>All</option>
          {labels.map((name, index) => (
            <option key={index} value={index + 1}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <p>
        Working: {duration(selectedRecap.workingMs)} · Median wait:{" "}
        {duration(selectedRecap.medianWaitMs)} · Worst:{" "}
        {duration(selectedRecap.worstWaitMs)}
      </p>
      <p>
        Blocked occurrences: {selectedRecap.blockedOccurrences} · Plated:{" "}
        {selectedRecap.plated} · 86’d: {selectedRecap.ended}
      </p>
      <p className="recapStatus">
        Observation started:{" "}
        {selectedRecap.startedAt === null
          ? "Unavailable"
          : new Date(selectedRecap.startedAt).toLocaleString()}
        {selectedRecap.partial && " · Partial, totals may change"}
        {selectedRecap.interrupted && " · Connection gap excluded"}
        {selectedRecap.truncated && " · Retained window truncated"}
      </p>
      <div className="recapRows" key={currentPage}>
        <table aria-label="Retained agent observations">
          <thead>
            <tr>
              <th scope="col">Cook</th>
              <th scope="col">Blocked</th>
              <th scope="col">Working</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(currentPage * 20, (currentPage + 1) * 20).map((row) => (
              <tr key={row.id}>
                <th scope="row">
                  {row.name} <span>({row.id})</span>
                </th>
                <td>
                  {duration(row.blockedMs)} · {row.blockedOccurrences}{" "}
                  {row.blockedOccurrences === 1 ? "wait" : "waits"}
                  {row.medianWaitMs !== null && (
                    <small>
                      Median {duration(row.medianWaitMs)} · Worst{" "}
                      {duration(row.worstWaitMs)}
                    </small>
                  )}
                </td>
                <td>
                  {duration(row.workingMs)}
                  <small>
                    {row.plated} plated · {row.ended} ended
                    {mixed && row.partial && " · partial"}
                  </small>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <p>No observations yet</p>}
      </div>
      {pages > 1 && (
        <nav aria-label="Recap pages">
          <button
            type="button"
            disabled={currentPage === 0}
            onClick={() => setPage(currentPage - 1)}
          >
            Previous
          </button>
          Page {currentPage + 1} of {pages}
          <button
            type="button"
            disabled={currentPage + 1 === pages}
            onClick={() => setPage(currentPage + 1)}
          >
            Next
          </button>
        </nav>
      )}
    </div>
  );
}

import { expect, it } from "vitest";
import workspaces from "../../protocol/fixtures/snapshot-workspaces.v1.json";
import { decodeFeedEvent } from "./state/feed-decoder";

const fixtures = import.meta.glob("../../protocol/fixtures/*.v1.json", {
  eager: true,
  import: "default",
});

it.each(Object.entries(fixtures))(
  "decodes the full %s fixture",
  (name, fixture) => {
    expect(decodeFeedEvent(JSON.stringify(fixture)), name).toEqual({
      kind: "accepted",
      event: fixture,
    });
  },
);

it("rejects a damaged state envelope but ignores malformed heartbeats", () => {
  for (const type of [undefined, null, 1, "new-kind"])
    expect(decodeFeedEvent(JSON.stringify({ ...workspaces, type })).kind).toBe(
      "rejected",
    );
  expect(
    decodeFeedEvent('{"version":1,"type":"heartbeat","agents":[]}').kind,
  ).toBe("noise");
  expect(decodeFeedEvent("{}").kind).toBe("noise");
});

it("rejects calendar rollover before it can change the queue", () => {
  function decodeTime(stateEnteredAt: string) {
    return decodeFeedEvent(
      JSON.stringify({
        ...workspaces,
        agents: [{ ...workspaces.agents[0], stateEnteredAt }],
      }),
    ).kind;
  }
  for (const time of [
    "2026-02-29T00:00:00Z",
    "2026-09-31T14:15:00+01:00",
    "2026-01-01T24:00:00Z",
  ])
    expect(decodeTime(time), time).toBe("rejected");
  for (const time of ["2024-02-29T00:00:00.001Z", "2026-03-31T23:59:59-04:00"])
    expect(decodeTime(time), time).toBe("accepted");
});

it("strictly validates bounded workspace scope metadata", () => {
  expect(decodeFeedEvent(JSON.stringify(workspaces)).kind).toBe("accepted");
  for (const invalid of [
    { ...workspaces, workspaces: [{ id: "", label: "empty" }] },
    {
      ...workspaces,
      workspaces: [
        { id: "same", label: "one" },
        { id: "same", label: "two" },
      ],
    },
    { ...workspaces, agents: [{ ...workspaces.agents[0], workspaceId: "" }] },
  ])
    expect(decodeFeedEvent(JSON.stringify(invalid)).kind).toBe("rejected");
});

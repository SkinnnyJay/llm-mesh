import { beforeEach, describe, expect, it } from "vitest";
import { useLabStore } from "../src/web/lib/store.js";
import type { LabActor, Topology } from "../src/shared/lab-types.js";

function actor(id: string): LabActor {
  return {
    id,
    role: "node",
    label: id,
    color: "#000",
    status: "up",
    createdAtMs: 0,
  };
}

function topology(...ids: string[]): Topology {
  return { actors: ids.map(actor), links: [] };
}

describe("lab store", () => {
  beforeEach(() => {
    useLabStore.setState({
      topology: { actors: [], links: [] },
      events: [],
      selectedId: null,
      packets: [],
    });
  });

  it("keeps a selection that is still in the topology", () => {
    useLabStore.getState().setTopology(topology("node_a", "node_b"));
    useLabStore.getState().select("node_a");

    useLabStore.getState().setTopology(topology("node_a", "node_b"));

    expect(useLabStore.getState().selectedId).toBe("node_a");
  });

  it("clears a selection whose actor has gone", () => {
    useLabStore.getState().setTopology(topology("node_a"));
    useLabStore.getState().select("node_a");

    useLabStore.getState().setTopology(topology("node_b"));

    expect(useLabStore.getState().selectedId).toBeNull();
  });

  it("does not animate a replayed event as a live packet", () => {
    useLabStore.getState().setTopology(topology("node_a", "node_b"));

    // The SSE route replays the recent buffer on connect; those events can be
    // far older than the packet TTL.
    useLabStore.getState().pushEvent({
      kind: "wire",
      from: "node_a",
      to: "node_b",
      stage: "forward",
      requestId: "req_old",
      at: Date.now() - 60_000,
    });

    expect(useLabStore.getState().events).toHaveLength(1);
    expect(useLabStore.getState().packets).toHaveLength(0);
  });

  it("animates a fresh wire event", () => {
    useLabStore.getState().setTopology(topology("node_a", "node_b"));

    useLabStore.getState().pushEvent({
      kind: "wire",
      from: "node_a",
      to: "node_b",
      stage: "forward",
      requestId: "req_new",
      at: Date.now(),
    });

    expect(useLabStore.getState().packets).toHaveLength(1);
  });
});

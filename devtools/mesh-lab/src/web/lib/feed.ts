import { useLabStore } from "./store";
import type { LabEvent, Topology } from "./types";

const PRUNE_INTERVAL_MS = 500;

let latestRequest = 0;

function refreshTopology(): void {
  // Two quick actor events start two fetches. Only the newer answer may land,
  // or a stale topology would bring back an actor that has just stopped.
  const request = ++latestRequest;
  fetch("/api/topology")
    .then((r) => r.json())
    .then((data: Topology) => {
      if (request === latestRequest) useLabStore.getState().setTopology(data);
    })
    .catch(() => {
    });
}

/** Connects to the supervisor for the life of the page. */
export function connectLabFeed(): void {
  refreshTopology();

  const source = new EventSource("/api/events");
  source.onmessage = (msg) => {
    try {
      const event = JSON.parse(msg.data as string) as LabEvent;
      useLabStore.getState().pushEvent(event);
      if (event.kind === "actor.up" || event.kind === "actor.down") refreshTopology();
    } catch {
    }
  };

  setInterval(() => useLabStore.getState().prunePackets(), PRUNE_INTERVAL_MS);
}

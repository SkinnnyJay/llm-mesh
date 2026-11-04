/**
 * The lab's connection to its supervisor: the topology, the live event stream,
 * and the timer that ages packets off the ring.
 *
 * These are subscriptions to things outside React, so they live outside React.
 * `main.tsx` connects once before the first render and the connection lasts as
 * long as the page, which also keeps StrictMode's double render from opening a
 * second event stream.
 */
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
      // Supervisor unreachable: keep the last topology; the next event retries.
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
      // ignore malformed SSE
    }
  };

  setInterval(() => useLabStore.getState().prunePackets(), PRUNE_INTERVAL_MS);
}

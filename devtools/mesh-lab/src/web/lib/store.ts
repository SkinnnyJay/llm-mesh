import { create } from "zustand";
import type { LabActor, LabEvent, LabLink, Topology } from "./types";

const MAX_VISIBLE_PACKETS = 200;
const PACKET_TTL_MS = 4_000;

type LabStore = {
  topology: Topology;
  events: LabEvent[];
  selectedId: string | null;
  packets: Array<{
    id: string;
    from: string;
    to: string;
    stage: string;
    color: string;
    createdAt: number;
  }>;
  setTopology: (topology: Topology) => void;
  select: (id: string | null) => void;
  pushEvent: (event: LabEvent) => void;
  prunePackets: () => void;
};

export const useLabStore = create<LabStore>((set, get) => ({
  topology: { actors: [], links: [] },
  events: [],
  selectedId: null,
  packets: [],
  setTopology: (topology) =>
    set((state) => ({
      topology,
      // A selection that is not in the topology is not a selection: leaving it
      // set renders the detail panel for a stopped actor, with live
      // Restart/Stop buttons for an id the supervisor has already deleted.
      selectedId:
        state.selectedId !== null &&
        topology.actors.some((actor) => actor.id === state.selectedId)
          ? state.selectedId
          : null,
    })),
  select: (id) => set({ selectedId: id }),
  pushEvent: (event) => {
    const events = [...get().events, event].slice(-200);
    if (event.kind === "wire") {
      const fromActor = get().topology.actors.find((a) => a.id === event.from);
      const color = fromActor?.color ?? "#7dd3fc";
      const packet = {
        id: `${event.requestId}-${event.stage}-${event.at}`,
        from: event.from,
        to: event.to,
        stage: event.stage,
        color,
        createdAt: event.at,
      };
      // Age-guard the insert too, not just the existing entries. The server
      // replays its whole backlog on SSE connect, so a minutes-old event was
      // becoming a freshly animated "live" packet.
      const fresh = Date.now() - packet.createdAt < PACKET_TTL_MS;
      set({
        events,
        packets: fresh
          ? [
              ...get().packets.filter((p) => Date.now() - p.createdAt < PACKET_TTL_MS),
              packet,
            ].slice(-MAX_VISIBLE_PACKETS)
          : get().packets.filter((p) => Date.now() - p.createdAt < PACKET_TTL_MS),
      });
    } else {
      set({ events });
    }
  },
  prunePackets: () => {
    const now = Date.now();
    set({ packets: get().packets.filter((p) => now - p.createdAt < PACKET_TTL_MS) });
  },
}));

export type { LabActor, LabEvent, LabLink, Topology };

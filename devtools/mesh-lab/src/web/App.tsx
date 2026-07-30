import { useEffect } from "react";
import { ActorPanel, EventFeed, Toolbar } from "@/components/panels/Controls";
import { RingCanvas } from "@/components/ring/RingCanvas";
import { useLabStore } from "@/lib/store";
import type { LabEvent, Topology } from "@/lib/types";

export function App() {
  const setTopology = useLabStore((s) => s.setTopology);
  const pushEvent = useLabStore((s) => s.pushEvent);

  useEffect(() => {
    let closed = false;
    void fetch("/api/topology")
      .then((r) => r.json())
      .then((data: Topology) => {
        if (!closed) setTopology(data);
      });

    const source = new EventSource("/api/events");
    source.onmessage = (msg) => {
      try {
        const event = JSON.parse(msg.data as string) as LabEvent;
        pushEvent(event);
        if (event.kind === "actor.up" || event.kind === "actor.down") {
          void fetch("/api/topology")
            .then((r) => r.json())
            .then((data: Topology) => setTopology(data));
        }
      } catch {
        // ignore malformed SSE
      }
    };
    return () => {
      closed = true;
      source.close();
    };
  }, [pushEvent, setTopology]);

  return (
    <div className="flex h-screen flex-col bg-slate-950 text-slate-100">
      <Toolbar />
      <div className="min-h-0 flex-1 p-3">
        <RingCanvas />
      </div>
      <EventFeed />
      <ActorPanel />
    </div>
  );
}

import { ActorPanel, EventFeed, Toolbar } from "@/components/panels/Controls";
import { RingCanvas } from "@/components/ring/RingCanvas";

export function App() {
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

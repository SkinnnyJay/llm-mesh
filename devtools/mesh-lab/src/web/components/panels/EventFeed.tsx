import { ScrollArea } from "@/components/ui/scroll-area";
import { eventKey } from "@/lib/event-key";
import { useLabStore } from "@/lib/store";

const VISIBLE_EVENTS = 40;

export function EventFeed() {
  const events = useLabStore((s) => s.events);
  return (
    <div className="flex h-48 flex-col border-t border-slate-800 bg-slate-950/90">
      <div className="px-4 py-2 text-xs uppercase tracking-wider text-slate-500">Live wire</div>
      <ScrollArea className="flex-1 px-4 pb-3">
        <ul className="space-y-1 font-mono text-[11px] text-slate-300">
          {[...events]
            .reverse()
            .slice(0, VISIBLE_EVENTS)
            .map((e) => (
              <li key={eventKey(e)}>
                {e.kind === "wire"
                  ? `${e.stage} ${e.from} → ${e.to}${e.preview ? ` · ${e.preview}` : ""}`
                  : e.kind === "hello"
                    ? "connected"
                    : `${e.kind} ${e.actorId} (${e.role})`}
              </li>
            ))}
        </ul>
      </ScrollArea>
    </div>
  );
}

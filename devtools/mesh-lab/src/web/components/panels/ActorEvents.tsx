import { ScrollArea } from "@/components/ui/scroll-area";
import { eventKey } from "@/lib/event-key";
import { useLabStore } from "@/lib/store";
import type { LabEvent } from "@/lib/types";

function concerns(event: LabEvent, actorId: string): boolean {
  if (event.kind === "actor.up" || event.kind === "actor.down") {
    return event.actorId === actorId;
  }
  if (event.kind === "wire") {
    return event.from === actorId || event.to === actorId;
  }
  return false;
}

export function ActorEvents({ actorId }: { actorId: string }) {
  const events = useLabStore((s) => s.events);
  const related = events.filter((event) => concerns(event, actorId));

  return (
    <ScrollArea className="h-[60vh] rounded-md border border-slate-800 p-2">
      <ul className="space-y-2 text-xs">
        {[...related].reverse().map((e) => (
          <li key={eventKey(e)} className="rounded border border-slate-800 bg-slate-900/70 p-2">
            <div className="font-medium text-slate-200">{e.kind}</div>
            <pre className="mt-1 whitespace-pre-wrap text-slate-400">
              {JSON.stringify(e, null, 2)}
            </pre>
          </li>
        ))}
      </ul>
    </ScrollArea>
  );
}

import { useState } from "react";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useLabStore } from "@/lib/store";
import type { LabActor } from "@/lib/types";
import { ActorActions, type BusyState } from "./ActorActions.js";
import { ActorChat, type ChatDraft } from "./ActorChat.js";
import { ActorDetail } from "./ActorDetail.js";
import { ActorEvents } from "./ActorEvents.js";

const DETAIL_TAB = "detail";

function ActorHeading({ actor }: { actor: LabActor | null }) {
  return (
    <SheetHeader>
      <SheetTitle className="flex items-center gap-2">
        {actor ? (
          <span
            className="inline-block h-2.5 w-2.5 rounded-full"
            style={{ background: actor.color }}
          />
        ) : null}
        {actor?.label ?? "Actor"}
      </SheetTitle>
      <SheetDescription>
        {actor?.role ?? "…"}
        {actor?.status ? ` · ${actor.status}` : ""} · actions run through the lab supervisor
      </SheetDescription>
    </SheetHeader>
  );
}

interface ActorTabsProps {
  actor: LabActor;
  draft: ChatDraft;
  busyState: BusyState;
}

function ActorTabs({ actor, draft, busyState }: ActorTabsProps) {
  return (
    <Tabs defaultValue={DETAIL_TAB} className="flex min-h-0 flex-1 flex-col">
      <TabsList>
        <TabsTrigger value={DETAIL_TAB}>Detail</TabsTrigger>
        <TabsTrigger value="chat">Chat</TabsTrigger>
        <TabsTrigger value="events">Events</TabsTrigger>
      </TabsList>

      <TabsContent value={DETAIL_TAB} className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        <ActorDetail actor={actor} />
        <Separator />
        <ActorActions actor={actor} {...busyState} />
      </TabsContent>

      <TabsContent value="chat" className="space-y-3">
        <ActorChat actor={actor} draft={draft} {...busyState} />
      </TabsContent>

      <TabsContent value="events" className="min-h-0 flex-1">
        <ActorEvents actorId={actor.id} />
      </TabsContent>
    </Tabs>
  );
}

export function ActorPanel() {
  const selectedId = useLabStore((s) => s.selectedId);
  const select = useLabStore((s) => s.select);
  const actor = useLabStore(
    (s) => s.topology.actors.find((candidate) => candidate.id === s.selectedId) ?? null,
  );
  const [message, setMessage] = useState("hello from mesh lab");
  const [lastReply, setLastReply] = useState<ChatDraft["lastReply"]>(null);
  const [busy, setBusy] = useState(false);

  return (
    <Sheet
      open={!!selectedId}
      onOpenChange={(open) => {
        if (open) return;
        setLastReply(null);
        select(null);
      }}
    >
      <SheetContent>
        <ActorHeading actor={actor} />
        {actor ? (
          <ActorTabs
            actor={actor}
            draft={{ message, setMessage, lastReply, setLastReply }}
            busyState={{ busy, setBusy }}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

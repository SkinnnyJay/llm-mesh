import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/input";
import { api } from "@/lib/api";
import { useLabStore } from "@/lib/store";
import type { LabActor, LabEvent, Topology } from "@/lib/types";
import {
  ClientMetadata,
  InferenceMetadata,
  NodeMetadata,
} from "./ActorMetadata.js";

export function ActorPanel() {
  const selectedId = useLabStore((s) => s.selectedId);
  const select = useLabStore((s) => s.select);
  const setTopology = useLabStore((s) => s.setTopology);
  const events = useLabStore((s) => s.events);
  // Derived, not a second copy: a local LabActor beside selectedId and
  // topology.actors is a third thing that can disagree with the other two, and
  // the way it disagrees is rendering Restart/Stop for an id the supervisor has
  // already deleted. `find` returns the stored reference, so this selector is
  // reference-stable.
  const actor = useLabStore(
    (s) => s.topology.actors.find((candidate) => candidate.id === s.selectedId) ?? null,
  );
  const [message, setMessage] = useState("hello from mesh lab");
  const [reply, setReply] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!selectedId) return;
    // The request is the refresh trigger — it makes the supervisor re-probe the
    // node. Only its topology is stored; the actor comes from there.
    void api<{ actor: LabActor; topology?: Topology }>(`/api/actors/${selectedId}`)
      .then((data) => {
        if (data.topology) setTopology(data.topology);
        setReply(null);
      })
      .catch(() => {
        // The actor is gone (404). setTopology will clear the selection on the
        // next update; drop the stale detail request quietly.
        select(null);
      });
  }, [selectedId, setTopology, select]);

  const related = events.filter((e): e is LabEvent => {
    if (e.kind === "hello") return false;
    if (e.kind === "actor.up" || e.kind === "actor.down") {
      return e.actorId === selectedId;
    }
    if (e.kind === "wire") {
      return e.from === selectedId || e.to === selectedId;
    }
    return false;
  });

  return (
    <Sheet open={!!selectedId} onOpenChange={(open) => !open && select(null)}>
      <SheetContent>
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
            {actor?.status ? ` · ${actor.status}` : ""} · actions run through the
            lab supervisor
          </SheetDescription>
        </SheetHeader>

        {actor ? (
          <Tabs defaultValue="detail" className="flex min-h-0 flex-1 flex-col">
            <TabsList>
              <TabsTrigger value="detail">Detail</TabsTrigger>
              <TabsTrigger value="chat">Chat</TabsTrigger>
              <TabsTrigger value="events">Events</TabsTrigger>
            </TabsList>

            <TabsContent value="detail" className="min-h-0 flex-1 space-y-3 overflow-y-auto">
              <div className="flex flex-wrap gap-2">
                <Badge style={{ borderColor: actor.color }}>{actor.id}</Badge>
                {actor.role === "node" && actor.trustProfile ? (
                  <Badge>{actor.trustProfile}</Badge>
                ) : null}
                {actor.role !== "client" && actor.executor ? (
                  <Badge>{actor.executor}</Badge>
                ) : null}
                {actor.role === "client" && actor.sessionId ? (
                  <Badge>session {actor.sessionId}</Badge>
                ) : null}
              </div>
              <Separator />
              {actor.role === "node" ? <NodeMetadata actor={actor} /> : null}
              {actor.role === "client" ? (
                <ClientMetadata actor={actor} />
              ) : null}
              {actor.role === "inference" ? (
                <InferenceMetadata actor={actor} />
              ) : null}
              <Separator />
              <div className="flex flex-wrap gap-2">
                {actor.role === "node" ? (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        void (async () => {
                          setBusy(true);
                          try {
                            const data = await api<{ topology: Topology }>(
                              `/api/nodes/${actor.id}/restart`,
                              { method: "POST" },
                            );
                            setTopology(data.topology);
                            select(null);
                          } finally {
                            setBusy(false);
                          }
                        })()
                      }
                    >
                      Restart
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={busy}
                      onClick={() =>
                        void (async () => {
                          setBusy(true);
                          try {
                            const data = await api<{ topology: Topology }>(
                              `/api/nodes/${actor.id}`,
                              { method: "DELETE" },
                            );
                            setTopology(data.topology);
                            select(null);
                          } finally {
                            setBusy(false);
                          }
                        })()
                      }
                    >
                      Stop
                    </Button>
                  </>
                ) : null}
                {actor.role === "client" ? (
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy}
                    onClick={() =>
                      void (async () => {
                        setBusy(true);
                        try {
                          const data = await api<{ topology: Topology }>(
                            `/api/clients/${actor.id}`,
                            { method: "DELETE" },
                          );
                          setTopology(data.topology);
                          select(null);
                        } finally {
                          setBusy(false);
                        }
                      })()
                    }
                  >
                    Stop client
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void (async () => {
                      setBusy(true);
                      try {
                        const data = await api<{
                          actor: LabActor;
                          topology?: Topology;
                        }>(`/api/actors/${actor.id}`);
                        if (data.topology) setTopology(data.topology);
                      } finally {
                        setBusy(false);
                      }
                    })()
                  }
                >
                  Refresh
                </Button>
              </div>
            </TabsContent>

            <TabsContent value="chat" className="space-y-3">
              {actor.role !== "client" ? (
                <p className="text-sm text-slate-400">
                  Select a client to compose and send a message.
                </p>
              ) : (
                <>
                  <Textarea
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    placeholder="Message…"
                  />
                  <Button
                    disabled={busy || !message.trim()}
                    onClick={() =>
                      void (async () => {
                        setBusy(true);
                        try {
                          const data = await api<{
                            reply: string;
                            actor?: LabActor;
                            topology: Topology;
                          }>(`/api/clients/${actor.id}/chat`, {
                            method: "POST",
                            body: JSON.stringify({ message }),
                          });
                          setReply(data.reply);
                          setTopology(data.topology);
                        } catch (e) {
                          setReply(
                            e instanceof Error ? e.message : String(e),
                          );
                        } finally {
                          setBusy(false);
                        }
                      })()
                    }
                  >
                    Send
                  </Button>
                  {reply ? (
                    <pre className="whitespace-pre-wrap rounded-md border border-slate-800 bg-slate-900 p-3 text-xs text-slate-200">
                      {reply}
                    </pre>
                  ) : null}
                </>
              )}
            </TabsContent>

            <TabsContent value="events" className="min-h-0 flex-1">
              <ScrollArea className="h-[60vh] rounded-md border border-slate-800 p-2">
                <ul className="space-y-2 text-xs">
                  {[...related].reverse().map((e, i) => (
                    <li
                      key={`${e.kind}-${e.at}-${i}`}
                      className="rounded border border-slate-800 bg-slate-900/70 p-2"
                    >
                      <div className="font-medium text-slate-200">{e.kind}</div>
                      <pre className="mt-1 whitespace-pre-wrap text-slate-400">
                        {JSON.stringify(e, null, 2)}
                      </pre>
                    </li>
                  ))}
                </ul>
              </ScrollArea>
            </TabsContent>
          </Tabs>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

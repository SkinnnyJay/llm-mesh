import { useEffect, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Textarea } from "@/components/ui/input";
import { useLabStore } from "@/lib/store";
import type {
  LabActor,
  LabClientActor,
  LabEvent,
  LabInferenceActor,
  LabNodeActor,
  Topology,
} from "@/lib/types";

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const body = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return body;
}

function fmtMs(ms: number | undefined): string {
  if (ms === undefined) return "—";
  return new Date(ms).toISOString();
}

function fmtDuration(ms: number | undefined): string {
  if (ms === undefined) return "—";
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

function MetaSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
        {title}
      </h3>
      <dl className="grid grid-cols-[minmax(7rem,9rem)_1fr] gap-x-3 gap-y-1.5 text-xs">
        {children}
      </dl>
    </div>
  );
}

function MetaRow({
  label,
  value,
}: {
  label: string;
  value: ReactNode;
}) {
  if (value === undefined || value === null || value === "") {
    return (
      <>
        <dt className="text-slate-500">{label}</dt>
        <dd className="break-all font-mono text-slate-600">—</dd>
      </>
    );
  }
  return (
    <>
      <dt className="text-slate-500">{label}</dt>
      <dd className="break-all font-mono text-slate-200">{value}</dd>
    </>
  );
}

function NodeMetadata({ actor }: { actor: LabNodeActor }) {
  return (
    <div className="space-y-4">
      <MetaSection title="Identity">
        <MetaRow label="labActorId" value={actor.id} />
        <MetaRow label="nodeId" value={actor.nodeId} />
        <MetaRow label="label" value={actor.label} />
        <MetaRow label="status" value={actor.status} />
        <MetaRow label="color" value={actor.color} />
        <MetaRow label="publicKey" value={actor.publicKey} />
      </MetaSection>
      <Separator />
      <MetaSection title="Bind">
        <MetaRow label="baseUrl" value={actor.baseUrl} />
        <MetaRow label="libp2pUrl" value={actor.libp2pUrl} />
        <MetaRow
          label="libp2pUrls"
          value={
            actor.libp2pUrls?.length
              ? actor.libp2pUrls.join("\n")
              : undefined
          }
        />
        <MetaRow label="dataDir" value={actor.dataDir} />
      </MetaSection>
      <Separator />
      <MetaSection title="Runtime">
        <MetaRow label="startedAt" value={fmtMs(actor.startedAtMs)} />
        <MetaRow label="uptime" value={fmtDuration(actor.uptimeMs)} />
        <MetaRow label="transport" value={actor.transport} />
        <MetaRow label="sessionCount" value={actor.sessionCount} />
        <MetaRow label="peerCount" value={actor.peerCount} />
      </MetaSection>
      <Separator />
      <MetaSection title="Policy / claims">
        <MetaRow label="trustProfile" value={actor.trustProfile} />
        <MetaRow label="executor" value={actor.executor} />
        <MetaRow
          label="executors"
          value={actor.executors?.join(", ")}
        />
        <MetaRow label="models" value={actor.models?.join(", ")} />
        <MetaRow label="protocol" value={actor.protocol} />
        <MetaRow
          label="toolExecuting"
          value={
            actor.toolExecuting === undefined
              ? undefined
              : String(actor.toolExecuting)
          }
        />
      </MetaSection>
      <Separator />
      <MetaSection title="Peers">
        <MetaRow label="peerIds" value={actor.peerIds?.join(", ")} />
        {actor.peers?.map((p) => (
          <MetaRow
            key={p.labActorId}
            label={p.labActorId}
            value={`${p.trustProfile} · ${p.baseUrl ?? "?"} · ${p.healthy === false ? "down" : "ok"}`}
          />
        ))}
      </MetaSection>
      <Separator />
      <MetaSection title="Profile / attestation">
        <MetaRow label="issuedAt" value={fmtMs(actor.issuedAtMs)} />
        <MetaRow label="expiresAt" value={fmtMs(actor.expiresAtMs)} />
        <MetaRow
          label="profileVerified"
          value={
            actor.profileVerified === undefined
              ? undefined
              : String(actor.profileVerified)
          }
        />
        <MetaRow
          label="attestation"
          value={
            actor.attestationPresent
              ? actor.attestationPlatform ?? "present"
              : actor.attestationPresent === false
                ? "absent"
                : undefined
          }
        />
      </MetaSection>
      <Separator />
      <MetaSection title="Lab">
        <MetaRow label="createdAt" value={fmtMs(actor.createdAtMs)} />
        <MetaRow label="restartCount" value={actor.restartCount} />
        <MetaRow label="inferenceActorId" value={actor.inferenceActorId} />
      </MetaSection>
    </div>
  );
}

function ClientMetadata({ actor }: { actor: LabClientActor }) {
  return (
    <div className="space-y-4">
      <MetaSection title="Identity">
        <MetaRow label="labActorId" value={actor.id} />
        <MetaRow label="label" value={actor.label} />
        <MetaRow label="status" value={actor.status} />
        <MetaRow label="color" value={actor.color} />
      </MetaSection>
      <Separator />
      <MetaSection title="Gateway">
        <MetaRow label="gatewayId" value={actor.gatewayId} />
        <MetaRow label="gatewayNodeId" value={actor.gatewayNodeId} />
        <MetaRow label="gatewayBaseUrl" value={actor.gatewayBaseUrl} />
        <MetaRow label="gatewayLabel" value={actor.gatewayLabel} />
      </MetaSection>
      <Separator />
      <MetaSection title="Session">
        <MetaRow label="sessionId" value={actor.sessionId} />
        <MetaRow label="turnCount" value={actor.turnCount} />
        <MetaRow label="messageCount" value={actor.messageCount} />
      </MetaSection>
      <Separator />
      <MetaSection title="Traffic">
        <MetaRow label="lastRequestId" value={actor.lastRequestId} />
        <MetaRow
          label="lastLatency"
          value={
            actor.lastLatencyMs !== undefined
              ? `${actor.lastLatencyMs}ms`
              : undefined
          }
        />
        <MetaRow label="lastStage" value={actor.lastStage} />
        <MetaRow label="lastError" value={actor.lastError} />
      </MetaSection>
      <Separator />
      <MetaSection title="Lab previews">
        <MetaRow label="lastPrompt" value={actor.lastPromptPreview} />
        <MetaRow label="lastReply" value={actor.lastReplyPreview} />
        <MetaRow label="createdAt" value={fmtMs(actor.createdAtMs)} />
      </MetaSection>
    </div>
  );
}

function InferenceMetadata({ actor }: { actor: LabInferenceActor }) {
  return (
    <div className="space-y-4">
      <MetaSection title="Inference">
        <MetaRow label="labActorId" value={actor.id} />
        <MetaRow label="label" value={actor.label} />
        <MetaRow label="status" value={actor.status} />
        <MetaRow label="executor" value={actor.executor} />
        <MetaRow label="createdAt" value={fmtMs(actor.createdAtMs)} />
      </MetaSection>
    </div>
  );
}

export function Toolbar() {
  const setTopology = useLabStore((s) => s.setTopology);
  const topology = useLabStore((s) => s.topology);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [executor, setExecutor] = useState<"fake" | "ollama">("fake");
  const nodes = topology.actors.filter((a) => a.role === "node");

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 bg-slate-950/80 px-4 py-3">
        <div className="mr-4">
          <div className="font-[family-name:var(--font-display)] text-lg tracking-tight text-slate-50">
            Mesh Lab
          </div>
          <div className="text-xs text-amber-400/90">
            MESH_LAB=1 · insecure local debug
          </div>
        </div>

        <Select
          value={executor}
          onValueChange={(v) => setExecutor(v as "fake" | "ollama")}
        >
          <SelectTrigger className="w-[7.5rem]" aria-label="Executor">
            <SelectValue placeholder="Executor" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="fake">fake</SelectItem>
            <SelectItem value="ollama">ollama</SelectItem>
          </SelectContent>
        </Select>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const data = await api<{ topology: Topology }>("/api/nodes", {
                    method: "POST",
                    body: JSON.stringify({ label: "Node", executor }),
                  });
                  setTopology(data.topology);
                })
              }
            >
              Spin up node
            </Button>
          </TooltipTrigger>
          <TooltipContent>Start a new mesh-node ({executor})</TooltipContent>
        </Tooltip>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="secondary" disabled={busy}>
              Spin up client
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuLabel>Attach to gateway</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={nodes.length === 0}
              onSelect={() =>
                void run(async () => {
                  const data = await api<{ topology: Topology }>("/api/clients", {
                    method: "POST",
                    body: "{}",
                  });
                  setTopology(data.topology);
                })
              }
            >
              Default (first node)
            </DropdownMenuItem>
            {nodes.map((node) => (
              <DropdownMenuItem
                key={node.id}
                onSelect={() =>
                  void run(async () => {
                    const data = await api<{ topology: Topology }>(
                      "/api/clients",
                      {
                        method: "POST",
                        body: JSON.stringify({ gatewayId: node.id }),
                      },
                    );
                    setTopology(data.topology);
                  })
                }
              >
                {node.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" disabled={busy || nodes.length === 0}>
              Run workflow
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuLabel>Local simulated stories</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {([
              ["jira", "private", "Private Jira incident triage"],
              ["slack", "public", "Public Slack status request"],
            ] as const).map(([source, sensitivity, message]) => (
              <DropdownMenuItem
                key={`${source}-${sensitivity}`}
                onSelect={() =>
                  void run(async () => {
                    const data = await api<{ topology: Topology }>("/api/workflows/run", {
                      method: "POST",
                      body: JSON.stringify({ source, sensitivity, message }),
                    });
                    setTopology(data.topology);
                  })
                }
              >
                {message}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        {error ? <span className="text-xs text-rose-400">{error}</span> : null}
      </div>
    </TooltipProvider>
  );
}

export function ActorPanel() {
  const selectedId = useLabStore((s) => s.selectedId);
  const select = useLabStore((s) => s.select);
  const setTopology = useLabStore((s) => s.setTopology);
  const events = useLabStore((s) => s.events);
  // Derived, not a second copy. The panel used to hold its own LabActor beside
  // selectedId and topology.actors, so all three could disagree — and after a
  // node was stopped elsewhere the panel kept rendering the stale actor with
  // live Restart/Stop buttons for an id the supervisor had already deleted.
  // `find` returns the stored reference, so this selector is reference-stable.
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

export function EventFeed() {
  const events = useLabStore((s) => s.events);
  return (
    <div className="flex h-48 flex-col border-t border-slate-800 bg-slate-950/90">
      <div className="px-4 py-2 text-xs uppercase tracking-wider text-slate-500">
        Live wire
      </div>
      <ScrollArea className="flex-1 px-4 pb-3">
        <ul className="space-y-1 font-mono text-[11px] text-slate-300">
          {[...events]
            .reverse()
            .slice(0, 40)
            .map((e, i) => (
              <li key={`${e.kind}-${"at" in e ? e.at : 0}-${i}`}>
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

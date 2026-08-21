import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { useLabStore } from "@/lib/store";
import type { LabActor, LabExecutor, Topology } from "@/lib/types";
import { useState } from "react";

export function Toolbar() {
  const setTopology = useLabStore((s) => s.setTopology);
  const topology = useLabStore((s) => s.topology);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [executor, setExecutor] = useState<LabExecutor>("fake");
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
          onValueChange={(v) => setExecutor(v as LabExecutor)}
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

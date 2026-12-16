import { useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { useLabStore } from "@/lib/store";
import type { LabActor, Topology } from "@/lib/types";

interface Removal {
  label: string;
  path: string;
  method: "POST" | "DELETE";
  variant: "secondary" | "destructive";
}

/** Actions that replace or remove the actor, after which the panel closes. */
function removalsFor(actor: LabActor): Removal[] {
  if (actor.role === "node") {
    const path = `/api/nodes/${actor.id}`;
    return [
      { label: "Restart", path: `${path}/restart`, method: "POST", variant: "secondary" },
      { label: "Stop", path, method: "DELETE", variant: "destructive" },
    ];
  }
  if (actor.role === "client") {
    const path = `/api/clients/${actor.id}`;
    return [{ label: "Stop client", path, method: "DELETE", variant: "destructive" }];
  }
  return [];
}

export function ActorActions({ actor }: { actor: LabActor }) {
  const select = useLabStore((s) => s.select);
  const refreshActor = useLabStore((s) => s.refreshActor);
  const setTopology = useLabStore((s) => s.setTopology);
  const [busy, setBusy] = useState(false);

  const whileBusy = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  };

  const remove = (removal: Removal): Promise<void> =>
    whileBusy(async () => {
      const data = await api<{ topology: Topology }>(removal.path, { method: removal.method });
      setTopology(data.topology);
      select(null);
    });

  return (
    <div className="flex flex-wrap gap-2">
      {removalsFor(actor).map((removal) => (
        <Button
          key={removal.label}
          size="sm"
          variant={removal.variant}
          disabled={busy}
          onClick={() => void remove(removal)}
        >
          {removal.label}
        </Button>
      ))}
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => void whileBusy(() => refreshActor(actor.id))}
      >
        Refresh
      </Button>
    </div>
  );
}

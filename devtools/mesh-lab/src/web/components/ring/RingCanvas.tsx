import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import { useEffect, useMemo } from "react";
import "@xyflow/react/dist/style.css";
import { ActorNode } from "@/components/ring/ActorNode";
import { PacketEdge, StaticEdge } from "@/components/ring/PacketEdge";
import { useLabStore } from "@/lib/store";
import type { LabActor } from "@/lib/types";

const nodeTypes = { actor: ActorNode };
const edgeTypes = { packet: PacketEdge, static: StaticEdge };

const CENTER = { x: 520, y: 360 };
const RADII = { client: 280, node: 170, inference: 70 };

function ringPosition(role: LabActor["role"], index: number, total: number) {
  const radius =
    role === "client"
      ? RADII.client
      : role === "node"
        ? RADII.node
        : RADII.inference;
  const angle = total === 0 ? 0 : (index / total) * Math.PI * 2 - Math.PI / 2;
  return {
    x: CENTER.x + Math.cos(angle) * radius,
    y: CENTER.y + Math.sin(angle) * radius,
  };
}

export function RingCanvas() {
  const topology = useLabStore((s) => s.topology);
  const packets = useLabStore((s) => s.packets);
  const selectedId = useLabStore((s) => s.selectedId);
  const select = useLabStore((s) => s.select);
  const prunePackets = useLabStore((s) => s.prunePackets);

  useEffect(() => {
    const timer = setInterval(prunePackets, 500);
    return () => clearInterval(timer);
  }, [prunePackets]);

  const nodes: Node[] = useMemo(() => {
    const byRole = {
      client: topology.actors.filter((a) => a.role === "client"),
      node: topology.actors.filter((a) => a.role === "node"),
      inference: topology.actors.filter((a) => a.role === "inference"),
    };
    return topology.actors.map((actor) => {
      const list = byRole[actor.role];
      const index = list.findIndex((a) => a.id === actor.id);
      const pos = ringPosition(actor.role, Math.max(index, 0), list.length || 1);
      return {
        id: actor.id,
        type: "actor",
        position: pos,
        data: { actor, selected: selectedId === actor.id },
        draggable: false,
      };
    });
  }, [topology, selectedId]);

  const edges: Edge[] = useMemo(() => {
    const staticEdges: Edge[] = topology.links.map((link) => ({
      id: link.id,
      source: link.from,
      target: link.to,
      type: "static",
      data: { muted: true },
    }));
    const packetEdges: Edge[] = packets.map((p) => ({
      id: `pkt-${p.id}`,
      source: p.from,
      target: p.to,
      type: "packet",
      data: { color: p.color, stage: p.stage },
      animated: true,
    }));
    return [...staticEdges, ...packetEdges];
  }, [topology.links, packets]);

  return (
    <div className="h-full w-full rounded-xl border border-slate-800 bg-[radial-gradient(circle_at_center,#0f172a_0%,#020617_70%)]">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_, node) => select(node.id)}
        onPaneClick={() => select(null)}
        minZoom={0.4}
        maxZoom={1.6}
      >
        <Background gap={24} color="#1e293b" />
        <Controls className="!bg-slate-900 !border-slate-700 !fill-slate-200" />
        <MiniMap
          className="!bg-slate-900 !border-slate-700"
          nodeColor={(n) => (n.data as { actor?: LabActor })?.actor?.color ?? "#64748b"}
        />
      </ReactFlow>
    </div>
  );
}

import { Handle, Position, type NodeProps } from "@xyflow/react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { LabActor } from "@/lib/types";

export type ActorNodeData = {
  actor: LabActor;
  selected: boolean;
};

export function ActorNode({ data }: NodeProps) {
  const { actor, selected } = data as ActorNodeData;
  return (
    <Card
      className="min-w-[140px] backdrop-blur"
      style={{
        borderColor: actor.color,
        boxShadow: selected ? `0 0 0 2px ${actor.color}` : undefined,
      }}
    >
      <Handle type="target" position={Position.Left} className="!bg-slate-500" />
      <CardHeader className="pb-1">
        <div className="flex items-center gap-2">
          <span
            className="inline-block h-2.5 w-2.5 rounded-full"
            style={{ background: actor.color }}
          />
          <CardTitle>{actor.label}</CardTitle>
        </div>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-1">
        <Badge>{actor.role}</Badge>
        {actor.status ? <Badge>{actor.status}</Badge> : null}
        {actor.role === "node" && actor.trustProfile ? (
          <Badge>{actor.trustProfile}</Badge>
        ) : null}
        {actor.role !== "client" && actor.executor ? (
          <Badge>{actor.executor}</Badge>
        ) : null}
        {actor.role === "node" && actor.sessionCount !== undefined ? (
          <Badge>sess {actor.sessionCount}</Badge>
        ) : null}
        {actor.role === "client" && actor.turnCount !== undefined ? (
          <Badge>turns {actor.turnCount}</Badge>
        ) : null}
      </CardContent>
      <Handle type="source" position={Position.Right} className="!bg-slate-500" />
    </Card>
  );
}

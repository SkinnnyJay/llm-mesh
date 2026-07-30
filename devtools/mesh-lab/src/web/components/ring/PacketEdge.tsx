import { BaseEdge, getBezierPath, type EdgeProps } from "@xyflow/react";

export function PacketEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
}: EdgeProps) {
  const [edgePath] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });
  const color = (data as { color?: string } | undefined)?.color ?? "#38bdf8";
  const stage = (data as { stage?: string } | undefined)?.stage ?? "";

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        style={{ stroke: color, strokeWidth: 2, opacity: 0.85 }}
      />
      <circle r="5" fill={color}>
        <animateMotion dur="1.2s" repeatCount="1" path={edgePath} fill="freeze" />
      </circle>
      {stage ? (
        <text>
          <textPath href={`#${id}`} startOffset="50%" className="fill-slate-300 text-[10px]">
            {stage}
          </textPath>
        </text>
      ) : null}
    </>
  );
}

export function StaticEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
}: EdgeProps) {
  const [edgePath] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });
  const muted = (data as { muted?: boolean } | undefined)?.muted ?? true;
  return (
    <BaseEdge
      id={id}
      path={edgePath}
      style={{
        stroke: muted ? "#334155" : "#64748b",
        strokeWidth: 1.5,
        strokeDasharray: muted ? "4 4" : undefined,
      }}
    />
  );
}

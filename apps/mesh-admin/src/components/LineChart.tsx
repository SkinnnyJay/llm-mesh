/**
 * A time-series line chart in plain SVG: thin 2px lines, a recessive grid, one
 * y-axis, a legend for two or more series, and a crosshair tooltip on hover.
 * Colour follows the series key, not its rank, so a line keeps its colour when
 * the others change.
 */
import { useState } from "react";
import { measureValue, shortTime } from "../lib/format";
import type { Series } from "../lib/types";

const PALETTE = ["--s1", "--s2", "--s3", "--s4", "--s5", "--s6", "--s7", "--s8"];
const PAD = { top: 12, right: 12, bottom: 22, left: 52 };

/** A stable colour per key: the order the keys sort in, so it never depends on the data. */
export function colorFor(key: string, keys: readonly string[]): string {
  const sorted = [...new Set(keys)].sort();
  const index = sorted.indexOf(key);
  return `var(${PALETTE[(index < 0 ? 0 : index) % PALETTE.length]})`;
}

function niceMax(value: number): number {
  if (value <= 0) return 1;
  const exponent = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (value <= step * exponent) return step * exponent;
  }
  return 10 * exponent;
}

export interface LineChartProps {
  title: string;
  measure: string;
  series: Series[];
  height?: number;
  /** All keys that could appear, so colours stay put as series come and go. */
  colorKeys?: readonly string[];
  /**
   * The drawing's width in SVG units. The SVG scales to its box, so a chart in
   * a half-width column draws narrower to keep its axis text a readable size.
   */
  width?: number;
}

export function LineChart({ title, measure, series, height = 180, colorKeys, width: WIDTH = 640 }: LineChartProps) {
  const [hover, setHover] = useState<number | null>(null);
  const points = series[0]?.points ?? [];
  const keys = colorKeys ?? series.map((line) => line.key);
  const maxValue = niceMax(Math.max(0, ...series.flatMap((line) => line.points.map((point) => point.v))));
  const plotW = WIDTH - PAD.left - PAD.right;
  const plotH = height - PAD.top - PAD.bottom;
  const first = points[0]?.t ?? 0;
  const last = points.at(-1)?.t ?? first + 1;
  const span = Math.max(1, last - first);
  const x = (t: number) => PAD.left + ((t - first) / span) * plotW;
  const y = (v: number) => PAD.top + plotH - (v / maxValue) * plotH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => fraction * maxValue);
  const labelEvery = Math.max(1, Math.ceil(points.length / 6));
  const empty = series.length === 0 || series.every((line) => line.points.every((point) => point.v === 0));
  const hovered = hover === null ? undefined : points[hover];

  const onMove = (event: React.MouseEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const px = ((event.clientX - box.left) / box.width) * WIDTH;
    const index = Math.round(((px - PAD.left) / plotW) * (points.length - 1));
    setHover(index >= 0 && index < points.length ? index : null);
  };

  return (
    <figure className="m-0 rounded-lg border border-[var(--axis)] bg-[var(--surface)] p-3">
      <figcaption className="mb-1 flex items-baseline justify-between gap-2">
        <span className="text-sm font-medium text-[var(--ink)]">{title}</span>
        {series.length > 1 ? (
          <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0 text-xs text-[var(--ink-2)]">
            {series.map((line) => (
              <li key={line.key} className="flex items-center gap-1">
                <span
                  aria-hidden
                  className="inline-block h-0.5 w-3 rounded"
                  style={{ background: colorFor(line.key, keys) }}
                />
                {line.key}
              </li>
            ))}
          </ul>
        ) : null}
      </figcaption>
      <div className="relative">
        <svg
          viewBox={`0 0 ${WIDTH} ${height}`}
          className="block h-auto w-full"
          role="img"
          aria-label={`${title}, ${series.length} series`}
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
        >
          {ticks.map((value) => (
            <g key={value}>
              <line
                x1={PAD.left}
                x2={WIDTH - PAD.right}
                y1={y(value)}
                y2={y(value)}
                stroke={value === 0 ? "var(--axis)" : "var(--grid)"}
                strokeWidth={1}
              />
              <text x={PAD.left - 6} y={y(value) + 3} textAnchor="end" fontSize={10} fill="var(--muted)">
                {value === 0 ? "0" : measureValue(measure, value)}
              </text>
            </g>
          ))}
          {points.map((point, index) =>
            index % labelEvery === 0 ? (
              <text key={point.t} x={x(point.t)} y={height - 6} textAnchor="middle" fontSize={10} fill="var(--muted)">
                {shortTime(point.t, span)}
              </text>
            ) : null,
          )}
          {series.map((line) => (
            <polyline
              key={line.key}
              fill="none"
              stroke={colorFor(line.key, keys)}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              points={line.points.map((point) => `${x(point.t).toFixed(1)},${y(point.v).toFixed(1)}`).join(" ")}
            />
          ))}
          {hovered !== undefined ? (
            <g>
              <line
                x1={x(hovered.t)}
                x2={x(hovered.t)}
                y1={PAD.top}
                y2={PAD.top + plotH}
                stroke="var(--ink-2)"
                strokeWidth={1}
                strokeDasharray="2 3"
              />
              {series.map((line) => {
                const point = line.points[hover ?? 0];
                return point === undefined ? null : (
                  <circle
                    key={line.key}
                    cx={x(point.t)}
                    cy={y(point.v)}
                    r={4}
                    fill={colorFor(line.key, keys)}
                    stroke="var(--surface)"
                    strokeWidth={2}
                  />
                );
              })}
            </g>
          ) : null}
        </svg>
        {empty ? (
          <p className="pointer-events-none absolute inset-0 m-0 flex items-center justify-center text-xs text-[var(--muted)]">
            Nothing in this window
          </p>
        ) : null}
        {hovered !== undefined ? (
          <div
            className="pointer-events-none absolute top-1 rounded border border-[var(--axis)] bg-[var(--plane)] px-2 py-1 text-xs shadow"
            style={{ left: `${Math.min(70, (x(hovered.t) / WIDTH) * 100)}%` }}
          >
            <div className="text-[var(--muted)]">{shortTime(hovered.t, 0)}</div>
            {series.map((line) => (
              <div key={line.key} className="flex items-center gap-2 text-[var(--ink)]">
                <span className="inline-block h-2 w-2 rounded-full" style={{ background: colorFor(line.key, keys) }} />
                <span className="text-[var(--ink-2)]">{line.key}</span>
                <span className="ml-auto mono">{measureValue(measure, line.points[hover ?? 0]?.v ?? 0)}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </figure>
  );
}

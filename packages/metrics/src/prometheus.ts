import type { LiveCounters } from "./recorder.js";

export interface Gauge {
  name: string;
  help: string;
  value: number;
  labels?: Record<string, string>;
}

const escapeLabel = (value: string): string =>
  value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');

function labelSet(labels: Record<string, string> | undefined): string {
  const entries = Object.entries(labels ?? {});
  if (entries.length === 0) return "";
  return `{${entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(",")}}`;
}

/**
 * Prometheus text exposition (version 0.0.4) of the node's counters and
 * gauges, so an operator who already runs Prometheus and Grafana needs nothing
 * else. Label values are agent ids, outcomes and refusal codes, never content.
 */
export function renderPrometheus(
  agent: string,
  counters: LiveCounters,
  gauges: readonly Gauge[] = [],
): string {
  const lines: string[] = [];
  const base = { agent };
  const counter = (name: string, help: string, value: number, labels = {}) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`);
    lines.push(`${name}${labelSet({ ...base, ...labels })} ${value}`);
  };

  lines.push(
    "# HELP mesh_requests_total Requests handled, by outcome.",
    "# TYPE mesh_requests_total counter",
  );
  const outcomes = Object.entries(counters.byOutcome);
  if (outcomes.length === 0) lines.push(`mesh_requests_total${labelSet({ ...base, outcome: "ok" })} 0`);
  for (const [outcome, value] of outcomes) {
    lines.push(`mesh_requests_total${labelSet({ ...base, outcome })} ${value}`);
  }
  lines.push(
    "# HELP mesh_refusals_total Requests the node refused, by reason.",
    "# TYPE mesh_refusals_total counter",
  );
  for (const [reason, value] of Object.entries(counters.byRefusal)) {
    lines.push(`mesh_refusals_total${labelSet({ ...base, reason })} ${value}`);
  }
  lines.push(
    "# HELP mesh_tokens_total Tokens the models reported, by kind.",
    "# TYPE mesh_tokens_total counter",
    `mesh_tokens_total${labelSet({ ...base, kind: "input" })} ${counters.inputTokens}`,
    `mesh_tokens_total${labelSet({ ...base, kind: "output" })} ${counters.outputTokens}`,
    `mesh_tokens_total${labelSet({ ...base, kind: "reasoning" })} ${counters.reasoningTokens}`,
  );
  lines.push(
    "# HELP mesh_cost_usd_total Cost in US dollars, reported by models or estimated from the price table.",
    "# TYPE mesh_cost_usd_total counter",
    `mesh_cost_usd_total${labelSet({ ...base, source: "reported" })} ${counters.costReportedUsd}`,
    `mesh_cost_usd_total${labelSet({ ...base, source: "estimated" })} ${counters.costEstimatedUsd}`,
  );
  counter(
    "mesh_request_duration_ms_total",
    "Summed request durations, for an average over a rate.",
    counters.durationSumMs,
  );

  const byName = new Map<string, Gauge[]>();
  for (const gauge of gauges) {
    const list = byName.get(gauge.name) ?? [];
    list.push(gauge);
    byName.set(gauge.name, list);
  }
  for (const [name, list] of byName) {
    lines.push(`# HELP ${name} ${list[0]!.help}`, `# TYPE ${name} gauge`);
    for (const gauge of list) {
      lines.push(`${name}${labelSet({ ...base, ...gauge.labels })} ${gauge.value}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

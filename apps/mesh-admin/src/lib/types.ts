/** What the admin API answers, as the console reads it. Types only: nothing here ships code. */
import type {
  AgentHealth,
  AgentSummary,
  ConfigEntry,
  LiveSettings,
  LogLine,
  TimelineStep,
} from "@mesh/admin-http";
import type { AuditEntry, InteractionRecord } from "@mesh/metrics";

export type {
  AgentHealth,
  AgentSummary,
  AuditEntry,
  ConfigEntry,
  InteractionRecord,
  LiveSettings,
  LogLine,
  TimelineStep,
};

export const WINDOWS = ["15m", "1h", "6h", "24h", "7d", "30d"] as const;
export type WindowName = (typeof WINDOWS)[number];

export interface Point {
  t: number;
  v: number;
}
export interface Series {
  key: string;
  points: Point[];
}

export interface Summary {
  requests: number;
  errors: number;
  errorRate: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  tokens: number;
  costReportedUsd: number;
  costEstimatedUsd: number;
  durationP95Ms: number;
  ttftP95Ms: number;
  usageReportedShare: number;
  activeSenders: number;
  models: string[];
}

export interface OverviewAgent extends AgentSummary {
  totals: Summary;
  active: boolean;
}

export interface Overview {
  window: WindowName;
  fromMs: number;
  toMs: number;
  stepMs: number;
  totals: Summary;
  agents: OverviewAgent[];
  activeAgents: number;
  recent: LiveEvent[];
  topTokens: { id: string; name: string; model: string | null; tokens: number; requests: number }[];
  series: {
    requests: Series[];
    tokens: Series[];
    errors: Series[];
    costUsd: Series[];
    durationP95Ms: Series[];
  };
}

export interface SessionInfo {
  remoteTargets: string[];
  allowedExecutors: string[];
  traceUrlTemplate: string | null;
}

export interface AgentDetail {
  summary?: Summary;
  series?: { requests: Series[]; tokens: Series[]; latency: Series[]; byModel: Series[] };
  interactions?: InteractionRecord[];
  health?: AgentHealth;
  healthError?: string;
  settings?: LiveSettings;
  restartOnly?: Record<string, string>;
  config?: ConfigEntry[];
  logs?: LogLine[];
}

export interface InteractionDetail {
  record: InteractionRecord;
  timeline: TimelineStep[];
}

export const MEASURE_NAMES = [
  "requests",
  "errors",
  "errorRate",
  "inputTokens",
  "outputTokens",
  "reasoningTokens",
  "tokens",
  "costUsd",
  "costReportedUsd",
  "costEstimatedUsd",
  "durationAvgMs",
  "durationP50Ms",
  "durationP95Ms",
  "durationP99Ms",
  "ttftAvgMs",
  "ttftP95Ms",
  "usageReportedShare",
] as const;
export type Measure = (typeof MEASURE_NAMES)[number];

export interface Filter {
  model?: string;
  sender?: string;
  executor?: string;
  outcome?: string;
  refusal?: string;
  mode?: "local" | "forwarded" | "refused" | "resumed";
}

export interface CustomMetric {
  id: string;
  name: string;
  measure: Measure;
  filter: Filter;
  groupBy?: string;
}

export interface AlertRule {
  id: string;
  name: string;
  measure: Measure;
  filter: Filter;
  comparator: ">" | "<";
  threshold: number;
  windowMinutes: number;
}

export interface AlertState {
  rule: AlertRule;
  value: number;
  firing: boolean;
}

export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
  reasoningPerMillion?: number;
}

export interface Tick {
  agentId: string;
  status: string;
  gauges: { name: string; value: number }[];
  counters: { requests: number; errors: number };
}

export interface LiveEvent {
  agentId: string;
  record: InteractionRecord;
}

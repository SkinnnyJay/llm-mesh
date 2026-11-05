/**
 * What the admin API needs from the node that hosts it. The node implements
 * this; the API never reaches past it, so it can be tested against a fake and
 * hosted by anything that can answer these questions.
 */
import type { Gauge, InteractionRecord, MetricsRecorder } from "@mesh/metrics";
import { z } from "zod";

export type AgentStatus = "running" | "stopped" | "starting" | "error";

export interface AgentSummary {
  id: string;
  name: string;
  status: AgentStatus;
  /** True for an agent created through the API, which the API can also remove. */
  managed: boolean;
  /** Where it runs: `local`, or the name of a remote target. */
  location: string;
  nodeId?: string;
  baseUrl?: string;
  executors: string[];
  model?: string;
  startedAtMs?: number;
  /** Why it is in `error`, when it is. */
  error?: string;
}

export interface PeerHealth {
  baseUrl: string;
  trustProfile: string;
  executors?: string[];
  lastSeenMs?: number;
}

export interface ExecutorHealth {
  kind: string;
  /** Unknown when the executor offers no way to ask. */
  reachable?: boolean;
  models?: string[];
  loaded?: string[];
  detail?: string;
}

export interface AgentHealth {
  nodeId: string;
  version: string;
  uptimeMs: number;
  transport: string;
  executors: ExecutorHealth[];
  peers: PeerHealth[];
  executions?: { active: number; max: number };
  connections?: {
    open: number;
    maxConnections: number;
    maxConnectionsPerAddress: number;
    refusedPerClient: number;
    topClients: { client: string; sockets: number }[];
  };
  memory: {
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    eventLoopDelayP99Ms: number;
    cachedSessions: number;
    cachedRequests: number;
    inFlight: number;
    replayEntries?: number;
    storeBytes?: number;
    openFds?: number;
    fdLimit?: number | "unlimited";
  };
  grant?: { expiresAtMs: number };
  attestation: { ok: boolean; detail?: string };
}

/** Settings a running node applies without a restart. */
export const LiveSettingsSchema = z
  .object({
    maxConcurrentPerSender: z.number().int().min(0),
    maxRequestsPerMinutePerSender: z.number().int().min(0),
    deniedSenders: z.array(z.string().min(1).max(200)).max(1_000),
    maxConnectionsPerAddress: z.number().int().min(0),
    maxConnections: z.number().int().min(0),
    trustedProxies: z.array(z.string().min(1).max(64)).max(100),
  })
  .strict();

export type LiveSettings = z.infer<typeof LiveSettingsSchema>;
/** A change to some live settings; an absent key keeps its value. */
export type LiveSettingsPatch = { [K in keyof LiveSettings]?: LiveSettings[K] | undefined };
export const LIVE_SETTING_KEYS = Object.keys(LiveSettingsSchema.shape) as (keyof LiveSettings)[];

/**
 * Settings that exist but only take effect at startup. The API names the flag
 * to change instead of pretending to apply them.
 */
export const RESTART_ONLY_SETTINGS: Record<string, string> = {
  executor: "--executor",
  model: "--model",
  ollamaUrl: "--ollama-url",
  transport: "--transport",
  host: "--host",
  port: "--port",
  dataDir: "--data-dir",
  trustProfile: "--trust-profile",
  peers: "--peer",
  logLevel: "--log-level",
  tls: "--tls-cert / --tls-key",
};

export interface ConfigEntry {
  key: string;
  /** Secrets are reported as `set` or `unset`, never their value. */
  value: unknown;
  source: "cli" | "env" | "file" | "default" | "options";
  secret?: boolean;
}

export interface LogLine {
  level: string;
  event: string;
  msg?: string;
  meta: Record<string, unknown>;
}

/** One agent the API can see and, if it runs here, control. */
export interface AgentHandle {
  summary(): AgentSummary;
  readonly recorder: MetricsRecorder;
  health(): Promise<AgentHealth>;
  settings(): LiveSettings;
  /** Applies and returns the new settings; throws a TypeError on a bad value. */
  updateSettings(patch: LiveSettingsPatch): LiveSettings;
  config(): ConfigEntry[];
  logs(limit: number): LogLine[];
  gauges(): Gauge[];
}

export const AgentSpecSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/, "letters, digits, spaces, dots, dashes, underscores"),
    executor: z.enum(["fake", "ollama", "cli-agent"]),
    model: z.string().min(1).max(200).optional(),
    ollamaUrl: z.string().url().optional(),
    trustProfile: z.enum(["owned", "public"]).default("owned"),
    peers: z.array(z.string().url()).max(64).default([]),
    autostart: z.boolean().default(true),
  })
  .strict();

export type AgentSpec = z.infer<typeof AgentSpecSchema>;

/** Starts, stops and removes agents on this host. Optional: a host may not offer it. */
export interface AgentSupervisor {
  /** Executor kinds this host lets the API create agents with. */
  allowedExecutors(): string[];
  create(spec: AgentSpec): Promise<AgentSummary>;
  start(id: string): Promise<AgentSummary>;
  stop(id: string): Promise<AgentSummary>;
  restart(id: string): Promise<AgentSummary>;
  remove(id: string): Promise<void>;
}

export interface AdminBackend {
  /** Every agent on this host: the node itself first, then any it supervises. */
  agents(): AgentHandle[];
  supervisor?: AgentSupervisor;
}

export interface RemoteTargetConfig {
  name: string;
  /** The remote node's admin base URL, such as `https://gpu-box:7801`. */
  url: string;
  password: string;
}

export type { InteractionRecord };

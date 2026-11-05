/** Fixed data for the console's snapshot tests: every time is a constant, so the HTML is too. */
import type { State } from "../src/lib/store";
import { initialState } from "../src/lib/store";
import type { InteractionRecord, Overview, Series, Summary } from "../src/lib/types";

export const T0 = Date.UTC(2026, 10, 4, 12, 0, 0);
const MINUTE = 60_000;

const line = (key: string, values: number[]): Series => ({
  key,
  points: values.map((v, index) => ({ t: T0 + index * MINUTE, v })),
});

const summary = (overrides: Partial<Summary> = {}): Summary => ({
  requests: 0,
  errors: 0,
  errorRate: 0,
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  tokens: 0,
  costReportedUsd: 0,
  costEstimatedUsd: 0,
  durationP95Ms: 0,
  ttftP95Ms: 0,
  usageReportedShare: 0,
  tokensPerSecond: 0,
  queueAvgMs: 0,
  reasoningShare: 0,
  activeSenders: 0,
  models: [],
  byMode: {},
  refusals: {},
  ...overrides,
});

const research = summary({
  requests: 42,
  errors: 2,
  errorRate: 2 / 42,
  inputTokens: 9_000,
  outputTokens: 21_500,
  reasoningTokens: 3_100,
  tokens: 33_600,
  costReportedUsd: 0.42,
  durationP95Ms: 2_400,
  ttftP95Ms: 380,
  usageReportedShare: 1,
  tokensPerSecond: 41.5,
  queueAvgMs: 6,
  reasoningShare: 3_100 / 24_600,
  activeSenders: 3,
  models: ["llama3.2"],
  byMode: { local: 35, forwarded: 5, refused: 2 },
  refusals: { "quota.rate": 2 },
});
const helper = summary({
  requests: 7,
  inputTokens: 300,
  outputTokens: 700,
  tokens: 1_000,
  costEstimatedUsd: 0.0021,
  durationP95Ms: 120,
  ttftP95Ms: 40,
  usageReportedShare: 1,
  activeSenders: 1,
  models: ["fake"],
});

export const overview: Overview = {
  window: "15m",
  fromMs: T0,
  toMs: T0 + 6 * MINUTE,
  stepMs: MINUTE,
  totals: summary({
    requests: 49,
    errors: 2,
    errorRate: 2 / 49,
    inputTokens: 9_300,
    outputTokens: 22_200,
    reasoningTokens: 3_100,
    tokens: 34_600,
    costReportedUsd: 0.42,
    costEstimatedUsd: 0.0021,
    durationP95Ms: 2_300,
    ttftP95Ms: 360,
    usageReportedShare: 1,
    activeSenders: 4,
    models: ["llama3.2", "fake"],
  }),
  agents: [
    {
      id: "node_0123456789abcdef0123456789abcdef",
      name: "research",
      status: "running",
      managed: false,
      location: "local",
      baseUrl: "http://127.0.0.1:8787",
      executors: ["ollama"],
      model: "llama3.2",
      totals: research,
      forwardedToWatched: 5,
      active: true,
    },
    {
      id: "agent-1a2b3c4d",
      name: "helper",
      status: "stopped",
      managed: true,
      location: "local",
      executors: ["fake"],
      totals: helper,
      forwardedToWatched: 0,
      active: false,
    },
  ],
  activeAgents: 1,
  recent: [],
  topTokens: [
    { id: "node_0123456789abcdef0123456789abcdef", name: "research", model: "llama3.2", tokens: 33_600, requests: 42 },
    { id: "agent-1a2b3c4d", name: "helper", model: "fake", tokens: 1_000, requests: 7 },
  ],
  series: {
    requests: [line("research", [4, 9, 6, 12, 8, 3]), line("helper", [0, 2, 1, 3, 0, 1])],
    tokens: [line("research", [3200, 7100, 5000, 9800, 6400, 2100]), line("helper", [0, 300, 100, 400, 0, 200])],
    errors: [line("research", [0, 1, 0, 1, 0, 0]), line("helper", [0, 0, 0, 0, 0, 0])],
    costUsd: [line("research", [0.04, 0.09, 0.06, 0.12, 0.08, 0.03]), line("helper", [0, 0.0006, 0.0002, 0.0009, 0, 0.0004])],
    durationP95Ms: [line("all", [1800, 2400, 2100, 2600, 2000, 1500])],
  },
};

export const record: InteractionRecord = {
  requestId: "req_fixture_1",
  sessionId: "session_fixture",
  sender: "node_fedcba9876543210fedcba9876543210",
  senderVerified: true,
  receivedAtMs: T0,
  finishedAtMs: T0 + 1_840,
  firstTokenAtMs: T0 + 320,
  outcome: "completed",
  executor: "ollama",
  model: "llama3.2",
  inputTokens: 210,
  outputTokens: 512,
  reasoningTokens: 96,
  loadMs: 12,
  promptMs: 140,
  generateMs: 1_500,
  costUsd: 0.0031,
  usageSource: "peer",
  outputEvents: 512,
  placement: {
    mode: "forwarded",
    peer: "http://gpu-box:8787",
    candidates: [
      { peer: "http://gpu-box:8787", decision: "eligible" },
      { peer: "http://pi:8787", decision: "excluded", reason: "does not run ollama" },
    ],
    attempts: [
      { peer: "http://laptop:8787", outcome: "dial-failed", reason: "ECONNREFUSED" },
      { peer: "http://gpu-box:8787", outcome: "served" },
    ],
  },
  phases: { admittedAtMs: T0 + 4, placedAtMs: T0 + 30, executorStartAtMs: T0 + 60, checkpointAtMs: T0 + 1_830 },
};

const refused: InteractionRecord = {
  requestId: "req_fixture_2",
  sender: "node_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  senderVerified: false,
  receivedAtMs: T0 + 5_000,
  finishedAtMs: T0 + 5_002,
  outcome: "failed",
  errorCode: "QUOTA_EXCEEDED",
  refusal: "quota.rate",
  outputEvents: 0,
  placement: { mode: "refused" },
  phases: {},
};

const AGENT = "node_0123456789abcdef0123456789abcdef";

export function fixtureState(overrides: Partial<State> = {}): State {
  return {
    ...initialState(),
    session: "authenticated",
    sessionInfo: { remoteTargets: [], allowedExecutors: ["fake", "ollama"], traceUrlTemplate: "https://trace.example/{requestId}" },
    window: "15m",
    connected: true,
    overview,
    live: [
      { agentId: AGENT, record },
      { agentId: AGENT, record: refused },
    ],
    agents: {
      [AGENT]: {
        summary: research,
        series: {
          requests: [line("ok", [4, 8, 6, 11, 8, 3]), line("QUOTA_EXCEEDED", [0, 1, 0, 1, 0, 0])],
          tokensPerSecond: [line("llama3.2", [38, 41, 40, 44, 42, 39])],
          latency: overview.series.durationP95Ms,
          byModel: [line("llama3.2", [3200, 7100, 5000, 9800, 6400, 2100])],
        },
        interactions: [refused, record],
        health: {
          nodeId: AGENT,
          version: "1.7.0",
          uptimeMs: 26 * 3_600_000 + 5 * 60_000,
          transport: "http",
          executors: [{ kind: "ollama", reachable: true, models: ["llama3.2", "qwen3"], loaded: ["llama3.2"] }],
          peers: [{ baseUrl: "http://gpu-box:8787", trustProfile: "owned" }],
          executions: { active: 1, max: 32 },
          connections: {
            open: 3,
            maxConnections: 1024,
            maxConnectionsPerAddress: 32,
            refusedPerClient: 0,
            topClients: [{ client: "127.0.0.1", sockets: 3 }],
          },
          memory: {
            rssBytes: 96 * 2 ** 20,
            heapUsedBytes: 41 * 2 ** 20,
            heapTotalBytes: 64 * 2 ** 20,
            eventLoopDelayP99Ms: 2.4,
            cachedSessions: 5,
            cachedRequests: 12,
            inFlight: 1,
            replayEntries: 340,
            storeBytes: 3 * 2 ** 20,
            openFds: 41,
          },
          attestation: { ok: true, detail: "software attestation: a signed claim, not a measurement" },
        },
        settings: {
          maxConcurrentPerSender: 4,
          maxRequestsPerMinutePerSender: 60,
          deniedSenders: ["node_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
          maxConnectionsPerAddress: 32,
          maxConnections: 1024,
          trustedProxies: [],
        },
        restartOnly: { model: "--model", port: "--port" },
        config: [
          { key: "executor", value: ["ollama"], source: "cli" },
          { key: "port", value: "8787", source: "default" },
          { key: "checkpointToken", value: "set", source: "env", secret: true },
        ],
        logs: [
          { level: "info", event: "node.started", meta: { baseUrl: "http://127.0.0.1:8787", transport: "http" } },
          { level: "warn", event: "metrics.write_failed", meta: { reason: "disk full" } },
        ],
      },
    },
    interaction: {
      record,
      timeline: [
        { step: "received", atMs: T0, offsetMs: 0 },
        { step: "admitted", atMs: T0 + 4, offsetMs: 4 },
        { step: "forwarded", atMs: T0 + 30, offsetMs: 30 },
        { step: "first token", atMs: T0 + 320, offsetMs: 320 },
        { step: "completed", atMs: T0 + 1_840, offsetMs: 1_840 },
      ],
    },
    prices: { "llama3.2": { inputPerMillion: 0.1, outputPerMillion: 0.4 } },
    customMetrics: [{ id: "llama-thinking", name: "Llama thinking tokens", measure: "reasoningTokens", filter: { model: "llama3.2" } }],
    customSeries: { "llama-thinking": { stepMs: MINUTE, series: [line("all", [100, 400, 300, 900, 600, 200])] } },
    alerts: [
      {
        id: "errors",
        name: "Error rate",
        measure: "errorRate",
        filter: {},
        comparator: ">",
        threshold: 0.02,
        windowMinutes: 5,
      },
    ],
    alertState: [
      {
        rule: { id: "errors", name: "Error rate", measure: "errorRate", filter: {}, comparator: ">", threshold: 0.02, windowMinutes: 5 },
        value: 0.048,
        firing: true,
      },
    ],
    security: {
      window: "15m",
      stepMs: MINUTE,
      atMs: T0,
      refusals: { "quota.rate": 2, admission: 1 },
      series: [line("quota.rate", [0, 1, 0, 1, 0, 0]), line("admission", [0, 0, 1, 0, 0, 0])],
      topRefusedSenders: [
        { key: "node_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", value: 2, requests: 2 },
        { key: "(unverified)", value: 1, requests: 1 },
      ],
      agents: [
        {
          id: AGENT,
          name: "research",
          refusals: { "quota.rate": 2, admission: 1 },
          connections: { open: 3, maxConnections: 1024, maxConnectionsPerAddress: 32, refusedPerClient: 4, topClients: [] },
          grant: { expiresAtMs: T0 + 6 * 3_600_000 },
          attestation: { ok: true },
          deniedSenders: ["node_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
          limits: { maxConcurrentPerSender: 4, maxRequestsPerMinutePerSender: 60 },
        },
      ],
    },
    audit: [
      {
        atMs: T0 + 60_000,
        actor: "admin",
        action: "settings.update",
        target: AGENT,
        before: { maxRequestsPerMinutePerSender: 120 },
        after: { maxRequestsPerMinutePerSender: 60 },
      },
    ],
    ...overrides,
  };
}

export { AGENT };

import http from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createMemoryMetricsStore,
  createMetricsRecorder,
  type InteractionRecord,
  type MetricsRecorder,
  type PriceTable,
} from "@mesh/metrics";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AdminBackend,
  type AdminServer,
  type AgentHandle,
  type AgentSpec,
  type AgentSummary,
  type LiveSettings,
  startAdminServer,
  timelineOf,
} from "../src/index.js";

const PASSWORD = "correct horse battery";
const servers: AdminServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** An override set to undefined removes that field, as a record that never had it. */
type Overrides = { [K in keyof InteractionRecord]?: InteractionRecord[K] | undefined };

function interaction(overrides: Overrides = {}): InteractionRecord {
  const now = Date.now();
  const merged: Overrides = {
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    sender: "did:key:alice",
    senderVerified: true,
    receivedAtMs: now - 50,
    finishedAtMs: now,
    firstTokenAtMs: now - 30,
    outcome: "completed",
    executor: "fake",
    model: "fake",
    inputTokens: 10,
    outputTokens: 5,
    outputEvents: 5,
    placement: { mode: "local" },
    phases: { admittedAtMs: now - 45, placedAtMs: now - 40, executorStartAtMs: now - 35 },
    usageSource: "executor",
    ...overrides,
  };
  for (const key of Object.keys(merged) as (keyof InteractionRecord)[]) {
    if (merged[key] === undefined) delete merged[key];
  }
  return merged as InteractionRecord;
}

interface FakeAgent extends AgentHandle {
  current: LiveSettings;
}

function fakeAgent(id: string, recorder: MetricsRecorder): FakeAgent {
  const agent: FakeAgent = {
    current: {
      maxConcurrentPerSender: 4,
      maxRequestsPerMinutePerSender: 60,
      deniedSenders: [],
      maxConnectionsPerAddress: 32,
      maxConnections: 1024,
      trustedProxies: [],
    },
    recorder,
    summary: (): AgentSummary => ({
      id,
      name: id,
      status: "running",
      managed: false,
      location: "local",
      executors: ["fake"],
      model: "fake",
    }),
    health: async () => ({
      nodeId: id,
      version: "test",
      uptimeMs: 1,
      transport: "http",
      executors: [{ kind: "fake", reachable: true }],
      peers: [],
      memory: {
        rssBytes: 1,
        heapUsedBytes: 1,
        heapTotalBytes: 1,
        eventLoopDelayP99Ms: 1,
        cachedSessions: 0,
        cachedRequests: 0,
        inFlight: 0,
      },
      attestation: { ok: true },
    }),
    settings: () => agent.current,
    updateSettings: (patch) => {
      const next = { ...agent.current };
      for (const [key, value] of Object.entries(patch)) {
        if (value !== undefined) (next as Record<string, unknown>)[key] = value;
      }
      agent.current = next;
      return next;
    },
    config: () => [
      { key: "executor", value: "fake", source: "cli" },
      { key: "MESH_ADMIN_PASSWORD", value: "set", source: "env", secret: true },
    ],
    logs: (limit) => [{ level: "info", event: "node.started", meta: {} }].slice(0, limit),
    gauges: () => [{ name: "mesh_in_flight", help: "Requests running now.", value: 0 }],
  };
  return agent;
}

interface Harness {
  server: AdminServer;
  agents: FakeAgent[];
  prices: PriceTable;
  created: AgentSpec[];
  cookie: string;
  api(pathname: string, init?: RequestInit): Promise<Response>;
}

async function start(
  options: {
    agentIds?: string[];
    remotes?: { name: string; url: string; password: string }[];
    consoleDir?: string;
    supervised?: boolean;
  } = {},
): Promise<Harness> {
  const documents = createMemoryMetricsStore();
  let prices: PriceTable = {};
  const agents = (options.agentIds ?? ["alpha"]).map((id) =>
    fakeAgent(
      id,
      createMetricsRecorder({ store: createMemoryMetricsStore(), prices: () => prices }),
    ),
  );
  const created: AgentSpec[] = [];
  const backend: AdminBackend = {
    agents: () => agents,
    ...(options.supervised === true
      ? {
          supervisor: {
            allowedExecutors: () => ["fake", "ollama"],
            create: async (spec) => {
              created.push(spec);
              return {
                id: `managed-${created.length}`,
                name: spec.name,
                status: "starting",
                managed: true,
                location: "local",
                executors: [spec.executor],
              };
            },
            start: async (id) => agents[0]!.summary() ?? { id },
            stop: async () => agents[0]!.summary(),
            restart: async () => agents[0]!.summary(),
            remove: async () => {},
          },
        }
      : {}),
  };
  const server = await startAdminServer({
    host: "127.0.0.1",
    port: 0,
    password: PASSWORD,
    backend,
    documents,
    prices: {
      get: () => prices,
      set: (table) => {
        prices = table;
      },
    },
    ...(options.remotes === undefined ? {} : { remoteTargets: options.remotes }),
    ...(options.consoleDir === undefined ? {} : { consoleDir: options.consoleDir }),
    tickMs: 100,
  });
  servers.push(server);
  const login = await fetch(`${server.baseUrl}/admin/v1/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(login.status).toBe(200);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  const harness: Harness = {
    server,
    agents,
    get prices() {
      return prices;
    },
    created,
    cookie,
    api: (pathname, init = {}) =>
      fetch(`${server.baseUrl}/admin/v1${pathname}`, {
        ...init,
        headers: {
          cookie,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
          ...(init.headers as Record<string, string> | undefined),
        },
      }),
  };
  return harness;
}

const json = async (response: Response) => {
  const body: unknown = await response.json();
  return body as Record<string, unknown> & unknown[];
};

describe("admin API: who may use it", () => {
  it("refuses a request with no session", async () => {
    const { server } = await start();
    const response = await fetch(`${server.baseUrl}/admin/v1/agents`);
    expect(response.status).toBe(401);
  });

  it("refuses a wrong password, then locks the address out", async () => {
    const { server } = await start();
    const attempt = () =>
      fetch(`${server.baseUrl}/admin/v1/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "not the password" }),
      });
    for (let i = 0; i < 5; i += 1) expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(429);
    const right = await fetch(`${server.baseUrl}/admin/v1/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(right.status).toBe(429);
  });

  it("reports each login attempt without the password tried", async () => {
    const attempts: unknown[] = [];
    const server = await startAdminServer({
      host: "127.0.0.1",
      port: 0,
      password: PASSWORD,
      backend: { agents: () => [] },
      documents: createMemoryMetricsStore(),
      prices: { get: () => ({}), set: () => {} },
      onLogin: (attempt) => attempts.push(attempt),
    });
    servers.push(server);
    const login = (password: string) =>
      fetch(`${server.baseUrl}/admin/v1/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
    await login("not the password");
    await login(PASSWORD);
    expect(attempts).toEqual([
      { address: "127.0.0.1", outcome: "wrong-password" },
      { address: "127.0.0.1", outcome: "ok" },
    ]);
    expect(JSON.stringify(attempts)).not.toContain("not the password");
  });

  it("sets an HttpOnly, SameSite=Strict cookie and ends it on logout", async () => {
    const { server } = await start();
    const login = await fetch(`${server.baseUrl}/admin/v1/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const setCookie = login.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const cookie = setCookie.split(";")[0]!;
    expect((await fetch(`${server.baseUrl}/admin/v1/session`, { headers: { cookie } })).status).toBe(200);
    await fetch(`${server.baseUrl}/admin/v1/logout`, { method: "POST", headers: { cookie } });
    expect((await fetch(`${server.baseUrl}/admin/v1/session`, { headers: { cookie } })).status).toBe(401);
  });

  it("accepts the password as a bearer token, for scrapers and other nodes", async () => {
    const { server } = await start();
    const response = await fetch(`${server.baseUrl}/admin/v1/prometheus`, {
      headers: { authorization: `Bearer ${PASSWORD}` },
    });
    expect(response.status).toBe(200);
  });

  it("refuses a cross-origin mutation and one that is not JSON", async () => {
    const harness = await start();
    const crossOrigin = await harness.api("/prices", {
      method: "PUT",
      body: "{}",
      headers: { origin: "https://evil.example" },
    });
    expect(crossOrigin.status).toBe(403);
    const form = await fetch(`${harness.server.baseUrl}/admin/v1/prices`, {
      method: "PUT",
      headers: { cookie: harness.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: "a=b",
    });
    expect(form.status).toBe(415);
  });

  it("sends security headers on every answer", async () => {
    const harness = await start();
    const response = await harness.api("/session");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});

describe("admin API: metrics", () => {
  it("sums every agent into the overview and ranks them by tokens", async () => {
    const harness = await start({ agentIds: ["alpha", "beta"] });
    const [alpha, beta] = harness.agents;
    alpha!.recorder.record(interaction({ inputTokens: 100, outputTokens: 50 }));
    beta!.recorder.record(interaction({ inputTokens: 10, outputTokens: 5 }));
    beta!.recorder.record(interaction({ outcome: "failed", errorCode: "EXECUTOR_FAILED" }));

    const overview = await json(await harness.api("/overview?window=1h"));
    const totals = overview.totals as { requests: number; errors: number; tokens: number };
    expect(totals).toMatchObject({ requests: 3, errors: 1, tokens: 180 });
    expect(overview.activeAgents).toBe(2);
    const top = overview.topTokens as { name: string; tokens: number }[];
    expect(top.map((entry) => [entry.name, entry.tokens])).toEqual([
      ["alpha", 150],
      ["beta", 30],
    ]);
    const requests = (overview.series as { requests: { key: string; points: { v: number }[] }[] }).requests;
    expect(requests.map((line) => [line.key, line.points.reduce((sum, p) => sum + p.v, 0)])).toEqual([
      ["alpha", 1],
      ["beta", 2],
    ]);
  });

  it("refuses an unknown window", async () => {
    const harness = await start();
    expect((await harness.api("/overview?window=3y")).status).toBe(400);
  });

  it("serves an agent's summary, series, rollups and recent interactions", async () => {
    const harness = await start();
    const agent = harness.agents[0]!;
    agent.recorder.record(interaction({ sender: "did:key:bob" }));
    agent.recorder.record(interaction({ sender: "did:key:carol", model: "llama" }));

    const summary = (await json(await harness.api("/agents/alpha/summary?window=15m"))).summary as {
      requests: number;
      activeSenders: number;
    };
    expect(summary).toMatchObject({ requests: 2, activeSenders: 2 });

    const byModel = await json(await harness.api("/agents/alpha/series?window=15m&measure=requests&groupBy=model"));
    expect((byModel.series as { key: string }[]).map((line) => line.key).sort()).toEqual(["fake", "llama"]);

    const filtered = await json(await harness.api("/agents/alpha/interactions?sender=did:key:bob"));
    expect(filtered).toHaveLength(1);

    const now = Date.now();
    const rollups = await json(await harness.api(`/agents/alpha/rollups?from=${now - 3_600_000}&to=${now + 60_000}`));
    expect((rollups as { count: number }[]).reduce((sum, row) => sum + row.count, 0)).toBe(2);
  });

  it("explains one interaction as a timeline", async () => {
    const harness = await start();
    const record = interaction({ requestId: "req-explain" });
    harness.agents[0]!.recorder.record(record);
    const detail = await json(await harness.api("/agents/alpha/interactions/req-explain"));
    expect((detail.timeline as { step: string }[]).map((step) => step.step)).toEqual([
      "received",
      "admitted",
      "placed",
      "executor started",
      "first token",
      "completed",
    ]);
    expect((await harness.api("/agents/alpha/interactions/req-unknown")).status).toBe(404);
  });

  it("serves health, config with secrets masked, and the log tail", async () => {
    const harness = await start();
    expect((await json(await harness.api("/agents/alpha/health"))).nodeId).toBe("alpha");
    const config = (await json(await harness.api("/agents/alpha/config"))) as unknown as { key: string; value: unknown }[];
    expect(config.find((entry) => entry.key === "MESH_ADMIN_PASSWORD")?.value).toBe("set");
    expect(await json(await harness.api("/agents/alpha/logs?limit=5"))).toHaveLength(1);
    expect((await harness.api("/agents/ghost/health")).status).toBe(404);
  });

  it("exposes Prometheus text that a scraper parses", async () => {
    const harness = await start();
    harness.agents[0]!.recorder.record(interaction());
    const text = await (await harness.api("/prometheus")).text();
    const samples = text.split("\n").filter((line) => line !== "" && !line.startsWith("#"));
    expect(samples.length).toBeGreaterThan(0);
    for (const sample of samples) {
      expect(sample).toMatch(/^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})? -?[0-9.e+-]+$/);
    }
    expect(text).toContain('mesh_requests_total{agent="alpha",outcome="ok"} 1');
  });

  it("streams a new interaction to an open console within a second", async () => {
    const harness = await start();
    const controller = new AbortController();
    const response = await harness.api("/events", { signal: controller.signal });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const started = Date.now();
    harness.agents[0]!.recorder.record(interaction({ requestId: "req-live" }));
    let seen = "";
    while (!seen.includes("req-live") && Date.now() - started < 1_000) {
      const chunk = await reader.read();
      if (chunk.done) break;
      seen += decoder.decode(chunk.value);
    }
    controller.abort();
    expect(seen).toContain("event: interaction");
    expect(seen).toContain("req-live");
  });
});

describe("admin API: changing things", () => {
  it("applies a live setting and audits the change", async () => {
    const harness = await start();
    const response = await harness.api("/agents/alpha/settings", {
      method: "PATCH",
      body: JSON.stringify({ maxRequestsPerMinutePerSender: 5, deniedSenders: ["did:key:mallory"] }),
    });
    expect(response.status).toBe(200);
    expect(harness.agents[0]!.current.maxRequestsPerMinutePerSender).toBe(5);
    expect(harness.agents[0]!.current.deniedSenders).toEqual(["did:key:mallory"]);
    const audit = (await json(await harness.api("/audit"))) as unknown as {
      action: string;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    }[];
    expect(audit[0]).toMatchObject({
      action: "settings.update",
      before: { maxRequestsPerMinutePerSender: 60, deniedSenders: [] },
      after: { maxRequestsPerMinutePerSender: 5, deniedSenders: ["did:key:mallory"] },
    });
  });

  it("refuses a setting that needs a restart and names the flag", async () => {
    const harness = await start();
    const response = await harness.api("/agents/alpha/settings", {
      method: "PATCH",
      body: JSON.stringify({ model: "llama3" }),
    });
    expect(response.status).toBe(409);
    expect((await json(response)).error).toContain("--model");
    const bad = await harness.api("/agents/alpha/settings", {
      method: "PATCH",
      body: JSON.stringify({ maxConnections: -1 }),
    });
    expect(bad.status).toBe(400);
  });

  it("estimates cost from a saved price table for the next request", async () => {
    const harness = await start();
    const put = await harness.api("/prices", {
      method: "PUT",
      body: JSON.stringify({ fake: { inputPerMillion: 1_000_000, outputPerMillion: 2_000_000 } }),
    });
    expect(put.status).toBe(200);
    harness.agents[0]!.recorder.record(interaction({ inputTokens: 1, outputTokens: 1 }));
    const summary = (await json(await harness.api("/agents/alpha/summary?window=15m"))).summary as {
      costEstimatedUsd: number;
    };
    expect(summary.costEstimatedUsd).toBeCloseTo(3);
  });

  it("evaluates a custom metric to the hand-computed total", async () => {
    const harness = await start({ agentIds: ["alpha", "beta"] });
    harness.agents[0]!.recorder.record(interaction({ model: "llama", outputTokens: 7 }));
    harness.agents[1]!.recorder.record(interaction({ model: "llama", outputTokens: 11 }));
    harness.agents[1]!.recorder.record(interaction({ model: "qwen", outputTokens: 100 }));
    const put = await harness.api("/custom-metrics/llama-output", {
      method: "PUT",
      body: JSON.stringify({ name: "Llama output", measure: "outputTokens", filter: { model: "llama" } }),
    });
    expect(put.status).toBe(200);
    const result = await json(await harness.api("/custom-metrics/llama-output/series?window=15m"));
    const points = (result.series as { points: { v: number }[] }[])[0]!.points;
    expect(points.reduce((sum, point) => sum + point.v, 0)).toBe(18);
    expect((result.total as { outputTokens: number }).outputTokens).toBe(18);

    expect((await harness.api("/custom-metrics/llama-output", { method: "DELETE" })).status).toBe(204);
    expect(await json(await harness.api("/custom-metrics"))).toEqual([]);
  });

  it("fires an alert when its rule is crossed", async () => {
    const harness = await start();
    harness.agents[0]!.recorder.record(interaction({ outcome: "failed", errorCode: "EXECUTOR_FAILED" }));
    harness.agents[0]!.recorder.record(interaction());
    await harness.api("/alerts/errors", {
      method: "PUT",
      body: JSON.stringify({ name: "Errors", measure: "errorRate", comparator: ">", threshold: 0.25, windowMinutes: 5 }),
    });
    await harness.api("/alerts/quiet", {
      method: "PUT",
      body: JSON.stringify({ name: "Too many", measure: "requests", comparator: ">", threshold: 10, windowMinutes: 5 }),
    });
    const state = (await json(await harness.api("/alerts/state"))) as unknown as {
      rule: { id: string };
      firing: boolean;
      value: number;
    }[];
    expect(state.map((entry) => [entry.rule.id, entry.firing])).toEqual([
      ["errors", true],
      ["quiet", false],
    ]);
  });

  it("creates an agent through the supervisor, only with an allowed executor", async () => {
    const harness = await start({ supervised: true });
    const created = await harness.api("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "worker one", executor: "fake" }),
    });
    expect(created.status).toBe(201);
    expect(harness.created[0]).toMatchObject({ name: "worker one", executor: "fake", autostart: true });
    const refused = await harness.api("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "shell", executor: "cli-agent" }),
    });
    expect(refused.status).toBe(403);
    const audit = (await json(await harness.api("/audit"))) as unknown as { action: string }[];
    expect(audit.map((entry) => entry.action)).toContain("agent.create");
  });

  it("answers 404 for agent management on a node without a supervisor", async () => {
    const harness = await start();
    const response = await harness.api("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "x", executor: "fake" }),
    });
    expect(response.status).toBe(404);
  });
});

describe("admin API: security", () => {
  it("reports refusals by reason, the senders refused most, and each agent's caps", async () => {
    const harness = await start();
    const agent = harness.agents[0]!;
    for (const refusal of ["quota.rate", "quota.rate", "admission"]) {
      agent.recorder.record(
        interaction({ outcome: "failed", errorCode: "REFUSED", refusal, sender: "did:key:mallory", placement: { mode: "refused" } }),
      );
    }
    agent.recorder.record(interaction());
    const security = await json(await harness.api("/security?window=15m"));
    expect(security.refusals).toEqual({ "quota.rate": 2, admission: 1 });
    expect(security.topRefusedSenders).toEqual([{ key: "did:key:mallory", value: 3, requests: 3 }]);
    const agents = security.agents as { name: string; limits: { maxRequestsPerMinutePerSender: number } }[];
    expect(agents[0]).toMatchObject({ name: "alpha", limits: { maxRequestsPerMinutePerSender: 60 } });
  });
});

describe("admin API: review regressions", () => {
  it("counts a forwarded request once, under the watched peer that ran it", async () => {
    const harness = await start({ agentIds: ["gateway", "worker", "edge"] });
    const [gateway, worker, edge] = harness.agents;
    const withUrl = (agent: FakeAgent, baseUrl: string) => {
      const summary = agent.summary;
      agent.summary = () => ({ ...summary(), baseUrl });
    };
    withUrl(gateway!, "http://127.0.0.1:8802");
    withUrl(worker!, "http://127.0.0.1:8801/");
    withUrl(edge!, "http://127.0.0.1:8803");
    // Forwarded to the watched worker: the worker's own record is the one that counts.
    gateway!.recorder.record(
      interaction({ outputTokens: 5, placement: { mode: "forwarded", peer: "http://127.0.0.1:8801" }, usageSource: "peer" }),
    );
    worker!.recorder.record(interaction({ outputTokens: 5, sender: "did:key:gateway" }));
    // Forwarded to a peer nobody here watches: the edge's record is all there is.
    edge!.recorder.record(
      interaction({ outputTokens: 7, placement: { mode: "forwarded", peer: "http://10.0.0.9:8787" }, usageSource: "peer" }),
    );

    const overview = await json(await harness.api("/overview?window=15m"));
    expect((overview.totals as { requests: number }).requests).toBe(2);
    expect((overview.totals as { outputTokens: number }).outputTokens).toBe(12);
    const agents = overview.agents as { name: string; forwardedToWatched: number; active: boolean }[];
    expect(agents.find((agent) => agent.name === "gateway")).toMatchObject({ forwardedToWatched: 1, active: true });
  });

  it("answers 400 and keeps the old settings when a value is refused", async () => {
    const harness = await start();
    const agent = harness.agents[0]!;
    const original = agent.updateSettings;
    agent.updateSettings = (patch) => {
      if (patch.trustedProxies?.includes("not-an-ip") === true) throw new TypeError("trustedProxies: not-an-ip");
      return original(patch);
    };
    const response = await harness.api("/agents/alpha/settings", {
      method: "PATCH",
      body: JSON.stringify({ trustedProxies: ["not-an-ip"] }),
    });
    expect(response.status).toBe(400);
    expect(await json(await harness.api("/audit"))).toEqual([]);
  });

  it("streams an agent that appeared after the console connected", async () => {
    const harness = await start();
    const controller = new AbortController();
    const response = await harness.api("/events", { signal: controller.signal });
    const reader = response.body!.getReader();
    const late = fakeAgent("late", createMetricsRecorder({ store: createMemoryMetricsStore() }));
    harness.agents.push(late);
    // The next tick reconciles the stream with the agents that exist now.
    await new Promise((resolve) => setTimeout(resolve, 250));
    late.recorder.record(interaction({ requestId: "req-late" }));
    const decoder = new TextDecoder();
    let seen = "";
    const started = Date.now();
    while (!seen.includes("req-late") && Date.now() - started < 2_000) {
      const chunk = await reader.read();
      if (chunk.done) break;
      seen += decoder.decode(chunk.value);
    }
    controller.abort();
    expect(seen).toContain("req-late");
  });
});

describe("admin API: other nodes", () => {
  it("keeps the page up when a remote lists its agents but fails on rollups", async () => {
    const remote = await start({ agentIds: ["gpu"] });
    const flaky: typeof fetch = async (input, init) => {
      if (String(input).includes("/rollups")) throw new Error("timed out");
      return fetch(input, init);
    };
    const documents = createMemoryMetricsStore();
    const server = await startAdminServer({
      host: "127.0.0.1",
      port: 0,
      password: PASSWORD,
      backend: { agents: () => [] },
      documents,
      prices: { get: () => ({}), set: () => {} },
      remoteTargets: [{ name: "box", url: remote.server.baseUrl, password: PASSWORD }],
      fetch: flaky,
    });
    servers.push(server);
    const auth = { authorization: `Bearer ${PASSWORD}` };
    expect((await fetch(`${server.baseUrl}/admin/v1/overview`, { headers: auth })).status).toBe(200);
    expect((await fetch(`${server.baseUrl}/admin/v1/alerts/state`, { headers: auth })).status).toBe(200);
  });

  it("proxies a remote agent however the client encoded its id", async () => {
    const remote = await start({ agentIds: ["gpu"] });
    const local = await start({ remotes: [{ name: "box", url: remote.server.baseUrl, password: PASSWORD }] });
    const health = await json(await local.api("/agents/box%7Egpu/health"));
    expect(health.nodeId).toBe("gpu");
  });

  it("lists a remote node's agents and proxies their detail", async () => {
    const remote = await start({ agentIds: ["gpu"] });
    remote.agents[0]!.recorder.record(interaction({ requestId: "req-remote", outputTokens: 40 }));
    const local = await start({
      agentIds: ["laptop"],
      remotes: [{ name: "box", url: remote.server.baseUrl, password: PASSWORD }],
    });
    const agents = (await json(await local.api("/agents"))) as unknown as AgentSummary[];
    expect(agents.map((agent) => [agent.id, agent.location])).toEqual([
      ["laptop", "local"],
      ["box~gpu", "box"],
    ]);
    const overview = await json(await local.api("/overview?window=1h"));
    expect((overview.totals as { tokens: number }).tokens).toBe(50);
    const detail = await json(await local.api(`/agents/${encodeURIComponent("box~gpu")}/interactions/req-remote`));
    expect((detail.record as { requestId: string }).requestId).toBe("req-remote");
  });

  it("tells apart two nodes that share a name", async () => {
    const remote = await start({ agentIds: ["box"] });
    const local = await start({ agentIds: ["box"], remotes: [{ name: "gpu", url: remote.server.baseUrl, password: PASSWORD }] });
    const agents = (await json(await local.api("/agents"))) as unknown as AgentSummary[];
    expect(agents.map((agent) => agent.name)).toEqual(["box", "box @ gpu"]);
  });

  it("marks an unreachable remote instead of failing the page", async () => {
    const local = await start({
      remotes: [{ name: "gone", url: "http://127.0.0.1:1", password: PASSWORD }],
    });
    const agents = (await json(await local.api("/agents"))) as unknown as AgentSummary[];
    expect(agents.find((agent) => agent.location === "gone")?.status).toBe("error");
    expect((await local.api("/overview")).status).toBe(200);
  });
});

describe("admin API: the console files", () => {
  it("serves the built console, falls back to index.html, and refuses traversal", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mesh-admin-console-"));
    await mkdir(path.join(dir, "assets"));
    await writeFile(path.join(dir, "index.html"), "<!doctype html><title>console</title>");
    await writeFile(path.join(dir, "assets", "app-abc.js"), "console.log(1)");
    const { server } = await start({ consoleDir: dir });
    const index = await fetch(`${server.baseUrl}/agents/alpha`);
    expect(index.status).toBe(200);
    expect(await index.text()).toContain("console");
    const asset = await fetch(`${server.baseUrl}/assets/app-abc.js`);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect((await fetch(`${server.baseUrl}/assets/missing.js`)).status).toBe(404);
    // fetch() would resolve the dots itself, so send the raw path.
    const raw = await new Promise<number>((resolve, reject) => {
      const url = new URL(server.baseUrl);
      const request = http.get(
        { host: url.hostname, port: url.port, path: "/%2e%2e/%2e%2e/etc/passwd" },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on("error", reject);
    });
    expect(raw).toBe(404);
  });
});

describe("timelineOf", () => {
  it("names a forwarded request's placement and a failure's code", () => {
    const record = interaction({
      outcome: "failed",
      errorCode: "PEER_FAILED",
      placement: { mode: "forwarded", peer: "http://peer" },
      firstTokenAtMs: undefined,
    });
    expect(timelineOf(record).map((step) => step.step)).toEqual([
      "received",
      "admitted",
      "forwarded",
      "executor started",
      "failed (PEER_FAILED)",
    ]);
  });
});

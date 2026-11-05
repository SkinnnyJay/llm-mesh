import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asRequestId, asSessionId } from "@mesh/domain";
import { createWebCryptoIdentity } from "@mesh/identity";
import { createSilentLogger } from "@mesh/logging";
import {
  canonicalBytes,
  computePolicyDigest,
  type ExecutionEvent,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterEach, describe, expect, it } from "vitest";
import { readAdminEnv } from "../src/admin-config.js";
import { createPriceCache, createSupervisor, startAdminConsole, type AdminConsole } from "../src/admin-console.js";
import { describeConfig } from "../src/admin-report.js";
import { NODE_BUILTINS } from "../src/config-shape.js";
import { startNode, type RunningNode } from "../src/start.js";

const PASSWORD = "a long admin password";
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `mesh-admin-${randomBytes(4).toString("hex")}-`));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

type Identity = Awaited<ReturnType<typeof createWebCryptoIdentity>>;

async function execute(
  baseUrl: string,
  prompt: string,
  identity?: Identity,
): Promise<ExecutionEvent[]> {
  identity ??= await createWebCryptoIdentity();
  const policy = { localOnly: false };
  const issuedAtMs = Date.now();
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: `msg_${randomUUID()}`,
    sender: await identity.getNodeId(),
    senderPublicKey: Buffer.from(await identity.getPublicKey()).toString("hex"),
    payloadType: "chat",
    issuedAtMs,
    expiresAtMs: issuedAtMs + 60_000,
    nonce: randomUUID(),
    sessionId: asSessionId(`session_${randomUUID()}`),
    requestId: asRequestId(`req_${randomUUID()}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
  };
  const envelope = { ...unsigned, signature: Buffer.from(await identity.sign(canonicalBytes(unsigned))).toString("hex") };
  const transport = createHttpPeerTransport();
  try {
    const events: ExecutionEvent[] = [];
    for await (const event of (await transport.dial(baseUrl)).execute(envelope)) events.push(event);
    return events;
  } finally {
    await transport.close();
  }
}

describe("readAdminEnv", () => {
  it("leaves the console off without a password", () => {
    expect(readAdminEnv({})).toBeNull();
  });

  it("refuses a short password", () => {
    expect(() => readAdminEnv({ MESH_ADMIN_PASSWORD: "short" })).toThrow("at least 12");
  });

  it("reads retention, targets and their passwords", () => {
    const config = readAdminEnv({
      MESH_ADMIN_PASSWORD: PASSWORD,
      MESH_ADMIN_PORT: "9000",
      MESH_ADMIN_RETENTION_DAYS: "14",
      MESH_ADMIN_CHUNK_DAYS: "7",
      MESH_ADMIN_TARGETS: "gpu=https://gpu:8790, pi=http://pi:8790",
      MESH_ADMIN_TARGET_PASSWORDS: "gpu=one-password-here,pi=two-password-here",
      MESH_ADMIN_TRACE_URL: "https://jaeger/trace?request={requestId}",
    });
    expect(config).toMatchObject({
      port: 9000,
      retention: { retentionDays: 14, chunkDays: 7, archiveChunks: 52 },
      targets: [
        { name: "gpu", url: "https://gpu:8790", password: "one-password-here" },
        { name: "pi", url: "http://pi:8790", password: "two-password-here" },
      ],
      traceUrlTemplate: "https://jaeger/trace?request={requestId}",
    });
  });

  it("names the variable that is wrong, even while the console is off", () => {
    expect(() => readAdminEnv({ MESH_ADMIN_RETENTION_DAYS: "0" })).toThrow("MESH_ADMIN_RETENTION_DAYS");
    expect(() => readAdminEnv({ MESH_ADMIN_TARGETS: "gpu=https://gpu" })).toThrow("no password for target");
    expect(() => readAdminEnv({ MESH_ADMIN_TRACE_URL: "https://jaeger" })).toThrow("{requestId}");
  });
});

describe("describeConfig", () => {
  it("names each value's source and masks secrets", () => {
    const entries = describeConfig(
      {
        merged: { ...NODE_BUILTINS, port: "9999", checkpointToken: "hunter2-secret" },
        fromCli: { port: "9999" },
        fromEnv: { checkpointToken: "hunter2-secret" },
        fromFile: {},
      },
      { MESH_ADMIN_PASSWORD: PASSWORD },
    );
    expect(entries.find((entry) => entry.key === "port")).toMatchObject({ value: "9999", source: "cli" });
    expect(entries.find((entry) => entry.key === "host")).toMatchObject({ source: "default" });
    expect(entries.find((entry) => entry.key === "checkpointToken")).toMatchObject({ value: "set", secret: true });
    expect(JSON.stringify(entries)).not.toContain("hunter2");
    expect(JSON.stringify(entries)).not.toContain(PASSWORD);
  });
});

describe("the admin console on a running node", () => {
  async function boot(): Promise<{ node: RunningNode; admin: AdminConsole; dataDir: string; api: (p: string, init?: RequestInit) => Promise<Response> }> {
    const dataDir = await tempDir();
    const prices = createPriceCache();
    const node = await startNode({ host: "127.0.0.1", port: 0, dataDir, prices: prices.get, agentName: "host" });
    cleanups.push(() => node.stop());
    const admin = await startAdminConsole({
      config: {
        password: PASSWORD,
        host: "127.0.0.1",
        port: 0,
        retention: { retentionDays: 7, chunkDays: 7, archiveChunks: 52 },
        targets: [],
        allowCliAgent: false,
      },
      host: node,
      dataDir,
      prices,
      logger: createSilentLogger(),
      startChild: startNode,
      childDefaults: { retention: { retentionDays: 7, chunkDays: 7, archiveChunks: 52 }, prices: prices.get },
    });
    cleanups.push(() => admin.close());
    const login = await fetch(`${admin.baseUrl}/admin/v1/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const api = (pathname: string, init: RequestInit = {}) =>
      fetch(`${admin.baseUrl}/admin/v1${pathname}`, {
        ...init,
        headers: { cookie, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
      });
    return { node, admin, dataDir, api };
  }

  it("records a real request with the tokens the executor reported", async () => {
    const { node, api } = await boot();
    const events = await execute(node.baseUrl, "one two three four");
    expect(events.some((event) => event.type === "usage")).toBe(true);

    const overview = (await (await api("/overview?window=15m")).json()) as {
      totals: { requests: number; inputTokens: number; outputTokens: number };
      activeAgents: number;
    };
    expect(overview.totals.requests).toBe(1);
    expect(overview.totals.inputTokens).toBe(4);
    expect(overview.totals.outputTokens).toBeGreaterThan(0);
    expect(overview.activeAgents).toBe(1);

    const interactions = (await (await api(`/agents/${node.nodeId}/interactions`)).json()) as {
      model?: string;
      usageSource?: string;
      placement: { mode: string };
    }[];
    expect(interactions[0]).toMatchObject({ model: "fake", usageSource: "executor", placement: { mode: "local" } });

    const health = (await (await api(`/agents/${node.nodeId}/health`)).json()) as {
      memory: { rssBytes: number; replayEntries: number };
      connections: { open: number };
    };
    expect(health.memory.rssBytes).toBeGreaterThan(0);
    expect(health.memory.replayEntries).toBeGreaterThanOrEqual(1);
  });

  it("changes a limit on the live node, which then refuses the next request", async () => {
    const { node, api } = await boot();
    const patch = await api(`/agents/${node.nodeId}/settings`, {
      method: "PATCH",
      body: JSON.stringify({ maxRequestsPerMinutePerSender: 1 }),
    });
    expect(patch.status).toBe(200);
    const sender = await createWebCryptoIdentity();
    const first = await execute(node.baseUrl, "a", sender);
    expect(first.some((event) => event.type === "completed")).toBe(true);
    const second = await execute(node.baseUrl, "b", sender);
    expect(second.some((event) => event.type === "completed")).toBe(false);
    expect(second.some((event) => event.type === "failed")).toBe(true);

    const refusals = (await (await api(`/agents/${node.nodeId}/interactions?outcome=error`)).json()) as {
      refusal?: string;
    }[];
    expect(refusals[0]?.refusal).toBe("quota.rate");
    const audit = (await (await api("/audit")).json()) as { action: string }[];
    expect(audit[0]?.action).toBe("settings.update");
  });

  it("creates, stops and removes an agent that is a node of its own", async () => {
    const { api, dataDir } = await boot();
    const created = await api("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "worker", executor: "fake" }),
    });
    expect(created.status).toBe(201);
    const summary = (await created.json()) as { id: string; status: string; baseUrl: string; managed: boolean };
    expect(summary).toMatchObject({ status: "running", managed: true });

    await execute(summary.baseUrl, "hello there");
    const detail = (await (await api(`/agents/${summary.id}/summary?window=15m`)).json()) as {
      summary: { requests: number };
    };
    expect(detail.summary.requests).toBe(1);

    const saved = JSON.parse(await readFile(path.join(dataDir, "agents.json"), "utf8")) as { id: string }[];
    expect(saved.map((entry) => entry.id)).toEqual([summary.id]);

    const stopped = (await (await api(`/agents/${summary.id}/stop`, { method: "POST" })).json()) as { status: string };
    expect(stopped.status).toBe("stopped");
    expect((await api(`/agents/${summary.id}/health`)).status).toBe(409);

    const refused = await api("/agents", { method: "POST", body: JSON.stringify({ name: "tools", executor: "cli-agent" }) });
    expect(refused.status).toBe(403);

    expect((await api(`/agents/${summary.id}`, { method: "DELETE" })).status).toBe(204);
    const agents = (await (await api("/agents")).json()) as { id: string }[];
    expect(agents.map((agent) => agent.id)).not.toContain(summary.id);
  });

  it("refuses to serve the console beyond loopback without TLS", async () => {
    const dataDir = await tempDir();
    const node = await startNode({ host: "127.0.0.1", port: 0, dataDir });
    cleanups.push(() => node.stop());
    await expect(
      startAdminConsole({
        config: {
          password: PASSWORD,
          host: "0.0.0.0",
          port: 0,
          retention: { retentionDays: 7, chunkDays: 7, archiveChunks: 52 },
          targets: [],
          allowCliAgent: false,
        },
        host: node,
        dataDir,
        prices: createPriceCache(),
        logger: createSilentLogger(),
        startChild: startNode,
        childDefaults: { retention: { retentionDays: 7, chunkDays: 7, archiveChunks: 52 }, prices: () => ({}) },
      }),
    ).rejects.toThrow("without TLS");
  });
});

describe("the agent supervisor", () => {
  async function supervisor() {
    const dataDir = await tempDir();
    const started: RunningNode[] = [];
    const alive = new Set<RunningNode>();
    const host = await startNode({ host: "127.0.0.1", port: 0, dataDir: path.join(dataDir, "host") });
    cleanups.push(() => host.stop());
    const sup = createSupervisor({
      dataDir,
      store: host.agent.recorder.store,
      logger: createSilentLogger(),
      allowCliAgent: false,
      startChild: async (options) => {
        const node = await startNode(options);
        started.push(node);
        alive.add(node);
        const stop = node.stop.bind(node);
        return {
          ...node,
          async stop() {
            alive.delete(node);
            await stop();
          },
        };
      },
      childDefaults: { retention: { retentionDays: 7, chunkDays: 7, archiveChunks: 52 }, prices: () => ({}) },
    });
    cleanups.push(() => sup.close());
    return { sup, started, alive, store: host.agent.recorder.store };
  }

  it("starts one child however many starts overlap", async () => {
    const { sup, started, alive } = await supervisor();
    const created = await sup.create({ name: "one", executor: "fake", trustProfile: "owned", peers: [], autostart: false });
    await Promise.all([sup.start(created.id), sup.start(created.id), sup.restart(created.id)]);
    // start, a no-op second start, then restart's stop and start: two children
    // ever, one alive, and it is the one the agent points at.
    expect(started).toHaveLength(2);
    expect(alive.size).toBe(1);
    expect(sup.handles()[0]!.summary().status).toBe("running");
    await sup.remove(created.id);
    expect(alive.size).toBe(0);
    expect(sup.handles()).toEqual([]);
  });

  it("still shows a stopped agent's history", async () => {
    const { sup } = await supervisor();
    const created = await sup.create({ name: "two", executor: "fake", trustProfile: "owned", peers: [], autostart: true });
    await execute(created.baseUrl!, "count me");
    await sup.handles()[0]!.recorder.flush();
    await sup.stop(created.id);
    const now = Date.now();
    const rows = await sup.handles()[0]!.recorder.store.rollups(now - 3_600_000, now + 60_000);
    expect(rows.reduce((sum, row) => sum + row.count, 0)).toBe(1);
  });

  it("saves only the settings an operator changed", async () => {
    const { sup, store } = await supervisor();
    const created = await sup.create({ name: "three", executor: "fake", trustProfile: "owned", peers: [], autostart: true });
    sup.handles()[0]!.updateSettings({ maxRequestsPerMinutePerSender: 7 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await store.getDocument(`settings:${created.id}`)).toEqual({ maxRequestsPerMinutePerSender: 7 });
  });
});

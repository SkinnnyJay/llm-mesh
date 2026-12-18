import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asSessionId, defined } from "@mesh/domain";
import type { SessionCheckpoint } from "@mesh/protocol";
import { createSqliteSessionStore } from "@mesh/session-sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { chat, chatWithFailover, fetchCheckpoint } from "../../apps/mesh-client/src/index.js";
import { pingDetailed } from "../../apps/mesh-client/src/ping.js";
import { type RunningNode, startNode } from "../../apps/mesh-node/src/start.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];

async function stopNodes(): Promise<void> {
  while (running.length > 0) {
    await defined(running.pop()).stop();
  }
}

afterEach(async () => {
  await stopNodes();
  while (dataDirs.length > 0) {
    await rm(defined(dataDirs.pop()), { recursive: true, force: true });
  }
});

async function start(options: Parameters<typeof startNode>[0]): Promise<RunningNode> {
  const node = await startNode(options);
  running.push(node);
  return node;
}

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-n3-${label}-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dir);
  return dir;
}

async function kill(node: RunningNode): Promise<void> {
  await node.stop();
  running.splice(running.indexOf(node), 1);
}

async function readSession(dataDir: string, sessionId: string) {
  const store = createSqliteSessionStore(path.join(dataDir, "sessions.sqlite"));
  try {
    return await store.get(asSessionId(sessionId));
  } finally {
    store.close();
  }
}

async function waitForCachedCheckpoint(
  stateDir: string,
  sessionId: string,
): Promise<SessionCheckpoint> {
  const file = path.join(stateDir, "checkpoints", `${sessionId}.json`);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      return JSON.parse(await readFile(file, "utf8")) as SessionCheckpoint;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`no cached checkpoint for ${sessionId} in ${stateDir}`);
}

function userMessages(messages: readonly { role: string; text: string }[]): string[] {
  return messages.filter((message) => message.role === "user").map((message) => message.text);
}

describe("three-node failover: N1 + N2 + N3, kill N3, continue on N2", () => {
  it("N1 sticks to N3, then routes to N2 once N3 is dead", { timeout: 20_000 }, async () => {
    const dirN2 = await tempDir("n2");
    const dirN3 = await tempDir("n3");
    const n2 = await start({ port: 0, dataDir: dirN2 });
    const n3 = await start({ port: 0, dataDir: dirN3 });
    const n1 = await start({
      port: 0,
      dataDir: await tempDir("n1"),
      peers: [{ baseUrl: n3.baseUrl }, { baseUrl: n2.baseUrl }],
    });

    const sessionId = "e2e-n3-gateway";
    const stateDir = await tempDir("client");
    await expect(chat({ url: n1.baseUrl, message: "turn one", sessionId, stateDir })).resolves.toBe(
      "turn one",
    );

    await expect(fetchCheckpoint(n3.baseUrl, sessionId)).resolves.toMatchObject({
      issuerNodeId: n3.nodeId,
      version: 1,
    });
    await expect(fetchCheckpoint(n2.baseUrl, sessionId)).resolves.toBeNull();

    await kill(n3);

    await expect(chat({ url: n1.baseUrl, message: "turn two", sessionId, stateDir })).resolves.toBe(
      "turn two",
    );
    await expect(fetchCheckpoint(n2.baseUrl, sessionId)).resolves.toMatchObject({
      issuerNodeId: n2.nodeId,
      version: 2,
      recentMessages: [
        { role: "user", text: "turn one" },
        { role: "assistant", text: "turn one" },
        { role: "user", text: "turn two" },
        { role: "assistant", text: "turn two" },
      ],
    });

    await stopNodes();
    const onN2 = await readSession(dirN2, sessionId);
    expect(userMessages(defined(onN2).recentMessages)).toEqual(["turn one", "turn two"]);
    const onN3 = await readSession(dirN3, sessionId);
    expect(userMessages(defined(onN3).recentMessages)).toEqual(["turn one"]);
  });

  it("client failover carries N3's transcript onto N2 after N3 dies", {
    timeout: 20_000,
  }, async () => {
    const dirN2 = await tempDir("n2");
    const n2 = await start({ port: 0, dataDir: dirN2 });
    const n3 = await start({ port: 0, dataDir: await tempDir("n3") });
    const stateDir = await tempDir("client-state");

    const sessionId = "e2e-n3-client";
    const urls = [n3.baseUrl, n2.baseUrl];
    await expect(
      chatWithFailover({ urls, message: "turn one", sessionId, stateDir }),
    ).resolves.toBe("turn one");

    const cached = await waitForCachedCheckpoint(stateDir, sessionId);
    expect(cached.issuerNodeId).toBe(n3.nodeId);

    await kill(n3);

    await expect(
      chatWithFailover({ urls, message: "turn two", sessionId, stateDir }),
    ).resolves.toBe("turn two");

    await expect(fetchCheckpoint(n2.baseUrl, sessionId)).resolves.toMatchObject({
      issuerNodeId: n2.nodeId,
      version: 2,
      policyDigest: cached.policyDigest,
      recentMessages: [
        { role: "user", text: "turn one" },
        { role: "assistant", text: "turn one" },
        { role: "user", text: "turn two" },
        { role: "assistant", text: "turn two" },
      ],
    });

    await stopNodes();
    const onN2 = await readSession(dirN2, sessionId);
    expect(userMessages(defined(onN2).recentMessages)).toEqual(["turn one", "turn two"]);
  });

  it("G10c: N1 fails fast when its only worker is dead", { timeout: 20_000 }, async () => {
    const n3 = await start({ port: 0, dataDir: await tempDir("n3") });
    const n1 = await start({
      port: 0,
      dataDir: await tempDir("n1"),
      peers: [{ baseUrl: n3.baseUrl }],
    });

    const sessionId = "e2e-n3-alone";
    const stateDir = await tempDir("client");
    await expect(chat({ url: n1.baseUrl, message: "turn one", sessionId, stateDir })).resolves.toBe(
      "turn one",
    );

    await kill(n3);

    await expect(
      chat({ url: n1.baseUrl, message: "turn two", sessionId, stateDir }),
    ).rejects.toThrow(/EXECUTOR_UNAVAILABLE/);
  });

  it("G10d: private work never falls back to the surviving public peer", {
    timeout: 20_000,
  }, async () => {
    const dirN2 = await tempDir("n2");
    const dirN3 = await tempDir("n3");
    const n2 = await start({ port: 0, dataDir: dirN2 });
    const n3 = await start({ port: 0, dataDir: dirN3 });
    const n1 = await start({
      port: 0,
      dataDir: await tempDir("n1"),
      peers: [
        { baseUrl: n3.baseUrl, trustProfile: "owned" },
        { baseUrl: n2.baseUrl, trustProfile: "public" },
      ],
    });

    const sessionId = "e2e-n3-private";
    await expect(
      chat({ url: n1.baseUrl, message: "turn one", sessionId, private: true }),
    ).resolves.toBe("turn one");
    await expect(fetchCheckpoint(n3.baseUrl, sessionId)).resolves.not.toBeNull();

    await kill(n3);

    await expect(
      chat({ url: n1.baseUrl, message: "turn two", sessionId, private: true }),
    ).rejects.toThrow(/POLICY_DENY/);
    await expect(fetchCheckpoint(n2.baseUrl, sessionId)).resolves.toBeNull();

    await stopNodes();
    await expect(readSession(dirN2, sessionId)).resolves.toBeNull();
    expect(userMessages(defined(await readSession(dirN3, sessionId)).recentMessages)).toEqual([
      "turn one",
    ]);
  });

  it("G10e: ping --json and stats describe the gateway", { timeout: 20_000 }, async () => {
    const n2 = await start({ port: 0, dataDir: await tempDir("n2") });
    const n3 = await start({ port: 0, dataDir: await tempDir("n3") });
    const n1 = await start({
      port: 0,
      dataDir: await tempDir("n1"),
      peers: [{ baseUrl: n3.baseUrl }, { baseUrl: n2.baseUrl }],
    });

    const pinged = await pingDetailed(n1.baseUrl);
    expect(pinged).toMatchObject({ ok: true, text: "PONG!", nodeId: n1.nodeId });
    expect(pinged.rttMs).toBeGreaterThanOrEqual(0);

    const stats = await (await fetch(`${n1.baseUrl}/v1/stats`)).json();
    expect(stats).toMatchObject({
      nodeId: n1.nodeId,
      baseUrl: n1.baseUrl,
      peerCount: 2,
      transport: "http",
    });
  });

  it("G10f: secret-like turn never hands its transcript to a surviving public peer", {
    timeout: 20_000,
  }, async () => {
    const dirN2 = await tempDir("n2");
    const dirN3 = await tempDir("n3");
    const n2 = await start({ port: 0, dataDir: dirN2 });
    const n3 = await start({ port: 0, dataDir: dirN3 });
    const n1 = await start({
      port: 0,
      dataDir: await tempDir("n1"),
      peers: [
        { baseUrl: n3.baseUrl, trustProfile: "owned" },
        { baseUrl: n2.baseUrl, trustProfile: "public" },
      ],
    });

    const sessionId = "e2e-n3-secret";
    const stateDir = await tempDir("client");
    const secret = "my api key is sk-abcdefghijklmnopqrstuvwxyz here";
    await expect(chat({ url: n1.baseUrl, message: secret, sessionId, stateDir })).resolves.toBe(
      secret,
    );
    await expect(fetchCheckpoint(n3.baseUrl, sessionId)).resolves.not.toBeNull();
    await expect(fetchCheckpoint(n2.baseUrl, sessionId)).resolves.toBeNull();

    await kill(n3);

    await expect(chat({ url: n1.baseUrl, message: secret, sessionId, stateDir })).rejects.toThrow(
      /POLICY_DENY/,
    );
    await expect(fetchCheckpoint(n2.baseUrl, sessionId)).resolves.toBeNull();

    await stopNodes();
    await expect(readSession(dirN2, sessionId)).resolves.toBeNull();
    expect(userMessages(defined(await readSession(dirN3, sessionId)).recentMessages)).toEqual([
      secret,
    ]);
  });

  it("G10g: later normal turn may use a public peer without the secret transcript", {
    timeout: 20_000,
  }, async () => {
    const dirN2 = await tempDir("n2");
    const n2 = await start({ port: 0, dataDir: dirN2 });
    const n3 = await start({ port: 0, dataDir: await tempDir("n3") });
    const n1 = await start({
      port: 0,
      dataDir: await tempDir("n1"),
      peers: [
        { baseUrl: n3.baseUrl, trustProfile: "owned" },
        { baseUrl: n2.baseUrl, trustProfile: "public" },
      ],
    });

    const sessionId = "e2e-n3-secret-then-normal";
    const stateDir = await tempDir("client");
    const secret = "my api key is sk-abcdefghijklmnopqrstuvwxyz here";
    await expect(chat({ url: n1.baseUrl, message: secret, sessionId, stateDir })).resolves.toBe(
      secret,
    );

    await kill(n3);

    await expect(
      chat({ url: n1.baseUrl, message: "hello after secret", sessionId, stateDir }),
    ).resolves.toBe("hello after secret");

    const onN2 = await fetchCheckpoint(n2.baseUrl, sessionId);
    expect(onN2).not.toBeNull();
    expect(userMessages(defined(onN2).recentMessages)).toEqual(["hello after secret"]);
    expect(defined(onN2).recentMessages.some((m) => m.text.includes("sk-"))).toBe(false);

    await stopNodes();
    expect(userMessages(defined(await readSession(dirN2, sessionId)).recentMessages)).toEqual([
      "hello after secret",
    ]);
  });
});

/**
 * N3 gate — three real nodes: N1 (client entry) + N2 + N3, work runs on N3,
 * N3 dies, the session keeps going on N2.
 *
 * N1: the gateway a client always dials; peers [N3, N2] in that order
 * N2: the fallback worker
 * N3: the preferred worker, killed mid-scenario
 *
 * G10a: gateway path — N1 skips the dead N3 and answers via N2, carrying N3's
 *       checkpoint onto N2 so the transcript continues
 * G10b: client path  — chat --fallback-url rehydrates N2 from N3's checkpoint
 * G10c: every worker dead → EXECUTOR_UNAVAILABLE instead of a hang
 * G10d: private work whose only owned worker died never lands on the public one
 * G10e: ping/stats report on the gateway itself, not the executing worker
 * G10f: secret-like turn (no --private) never hands its transcript to a public peer
 * G10g: after a secret turn, a later normal turn may use a public peer without the transcript
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asSessionId } from "@mesh/domain";
import type { SessionCheckpoint } from "@mesh/protocol";
import { createSqliteSessionStore } from "@mesh/session-sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { chat, chatWithFailover, fetchCheckpoint } from "../../apps/mesh-client/src/index.js";
import { pingDetailed } from "../../apps/mesh-client/src/ping.js";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];

async function stopNodes(): Promise<void> {
  while (running.length > 0) {
    await running.pop()!.stop();
  }
}

afterEach(async () => {
  await stopNodes();
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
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

/** Stops a node and forgets it, so cleanup does not stop it twice. */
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

/**
 * chatWithFailover caches the checkpoint after the answer is returned, so the
 * test waits for that write before killing the node that produced it.
 */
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

describe("N3 gate — N1 + N2 + N3, kill N3, continue on N2", () => {
  it("G10a: N1 sticks to N3, then routes to N2 once N3 is dead", { timeout: 20_000 }, async () => {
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
    await expect(chat({ url: n1.baseUrl, message: "turn one", sessionId })).resolves.toBe(
      "turn one",
    );

    // N3 is first in the peer list, so it owns the session; N2 saw nothing.
    await expect(fetchCheckpoint(n3.baseUrl, sessionId)).resolves.toMatchObject({
      issuerNodeId: n3.nodeId,
      version: 1,
    });
    await expect(fetchCheckpoint(n2.baseUrl, sessionId)).resolves.toBeNull();

    await kill(n3);

    await expect(chat({ url: n1.baseUrl, message: "turn two", sessionId })).resolves.toBe(
      "turn two",
    );
    // N1 cached N3's checkpoint and installed it on N2 before forwarding, so
    // N2 continues N3's transcript instead of starting an empty session — and
    // the turn N3 already acknowledged is not replayed onto N2.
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
    expect(userMessages(onN2!.recentMessages)).toEqual(["turn one", "turn two"]);
    const onN3 = await readSession(dirN3, sessionId);
    expect(userMessages(onN3!.recentMessages)).toEqual(["turn one"]);
  });

  it(
    "G10b: client failover carries N3's transcript onto N2 after N3 dies",
    { timeout: 20_000 },
    async () => {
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
      expect(userMessages(onN2!.recentMessages)).toEqual(["turn one", "turn two"]);
    },
  );

  it("G10c: N1 fails fast when its only worker is dead", { timeout: 20_000 }, async () => {
    const n3 = await start({ port: 0, dataDir: await tempDir("n3") });
    const n1 = await start({
      port: 0,
      dataDir: await tempDir("n1"),
      peers: [{ baseUrl: n3.baseUrl }],
    });

    const sessionId = "e2e-n3-alone";
    await expect(chat({ url: n1.baseUrl, message: "turn one", sessionId })).resolves.toBe(
      "turn one",
    );

    await kill(n3);

    await expect(
      chat({ url: n1.baseUrl, message: "turn two", sessionId }),
    ).rejects.toThrow(/EXECUTOR_UNAVAILABLE/);
  });

  it(
    "G10d: private work never falls back to the surviving public peer",
    { timeout: 20_000 },
    async () => {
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

      // Owned worker is dead and a public peer survives — POLICY_DENY, not
      // EXECUTOR_UNAVAILABLE, so clients know the refusal is policy, not outage.
      await expect(
        chat({ url: n1.baseUrl, message: "turn two", sessionId, private: true }),
      ).rejects.toThrow(/POLICY_DENY/);
      await expect(fetchCheckpoint(n2.baseUrl, sessionId)).resolves.toBeNull();

      await stopNodes();
      await expect(readSession(dirN2, sessionId)).resolves.toBeNull();
      expect(userMessages((await readSession(dirN3, sessionId))!.recentMessages)).toEqual([
        "turn one",
      ]);
    },
  );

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

  it(
    "G10f: secret-like turn never hands its transcript to a surviving public peer",
    { timeout: 20_000 },
    async () => {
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
      const secret = "my api key is sk-abcdefghijklmnopqrstuvwxyz here";
      // Client signs secret-like prompts as private (no --private flag).
      await expect(chat({ url: n1.baseUrl, message: secret, sessionId })).resolves.toBe(
        secret,
      );
      await expect(fetchCheckpoint(n3.baseUrl, sessionId)).resolves.not.toBeNull();
      await expect(fetchCheckpoint(n2.baseUrl, sessionId)).resolves.toBeNull();

      await kill(n3);

      // Owned worker is dead; public peer must not receive the secret transcript
      // (and private placement refuses the public peer for a secret-like prompt).
      await expect(
        chat({ url: n1.baseUrl, message: secret, sessionId }),
      ).rejects.toThrow(/POLICY_DENY/);
      await expect(fetchCheckpoint(n2.baseUrl, sessionId)).resolves.toBeNull();

      await stopNodes();
      await expect(readSession(dirN2, sessionId)).resolves.toBeNull();
      expect(userMessages((await readSession(dirN3, sessionId))!.recentMessages)).toEqual([
        secret,
      ]);
    },
  );

  it(
    "G10g: later normal turn may use a public peer without the secret transcript",
    { timeout: 20_000 },
    async () => {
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
      const secret = "my api key is sk-abcdefghijklmnopqrstuvwxyz here";
      await expect(chat({ url: n1.baseUrl, message: secret, sessionId })).resolves.toBe(
        secret,
      );

      await kill(n3);

      // Normal follow-up is placeable on the public peer, but N1 must not push
      // the secret-bearing checkpoint there.
      await expect(
        chat({ url: n1.baseUrl, message: "hello after secret", sessionId }),
      ).resolves.toBe("hello after secret");

      const onN2 = await fetchCheckpoint(n2.baseUrl, sessionId);
      expect(onN2).not.toBeNull();
      expect(userMessages(onN2!.recentMessages)).toEqual(["hello after secret"]);
      expect(onN2!.recentMessages.some((m) => m.text.includes("sk-"))).toBe(false);

      await stopNodes();
      expect(userMessages((await readSession(dirN2, sessionId))!.recentMessages)).toEqual([
        "hello after secret",
      ]);
    },
  );
});

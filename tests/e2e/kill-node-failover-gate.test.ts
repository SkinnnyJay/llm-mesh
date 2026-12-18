import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asRequestId, asSessionId, MeshErrorCode } from "@mesh/domain";
import { createWebCryptoIdentity } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type PeerTransport,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createSqliteSessionStore } from "@mesh/session-sqlite";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterEach, describe, expect, it } from "vitest";
import { chat, fetchCheckpoint, rehydrate } from "../../apps/mesh-client/src/index.js";
import { type RunningNode, startNode } from "../../apps/mesh-node/src/start.js";
import { defined } from "../support/defined.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const transports: PeerTransport[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await defined(running.pop()).stop();
  }
  while (transports.length > 0) {
    await defined(transports.pop()).close();
  }
  while (dataDirs.length > 0) {
    await rm(defined(dataDirs.pop()), { recursive: true, force: true });
  }
});

async function signEnvelope(sessionId: string, prompt: string): Promise<Envelope> {
  const identity = await createWebCryptoIdentity();
  const issuedAtMs = Date.now();
  const policy = { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: `msg_${randomUUID()}`,
    sender: await identity.getNodeId(),
    senderPublicKey: Buffer.from(await identity.getPublicKey()).toString("hex"),
    payloadType: "chat",
    issuedAtMs,
    expiresAtMs: issuedAtMs + 60_000,
    nonce: randomUUID(),
    sessionId: asSessionId(sessionId),
    requestId: asRequestId(`req_${randomUUID()}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
  };
  const signature = await identity.sign(canonicalBytes(unsigned));

  return { ...unsigned, signature: Buffer.from(signature).toString("hex") };
}

async function execute(baseUrl: string, envelope: Envelope): Promise<ExecutionEvent[]> {
  const transport = createHttpPeerTransport();
  transports.push(transport);
  const connection = await transport.dial(baseUrl);
  try {
    const events: ExecutionEvent[] = [];
    for await (const event of connection.execute(envelope)) {
      events.push(event);
    }
    return events;
  } finally {
    await connection.close();
  }
}

async function tempDataDir(): Promise<string> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), `mesh-${randomBytes(4).toString("hex")}-`));
  dataDirs.push(dataDir);
  return dataDir;
}

async function start(dataDir: string): Promise<RunningNode> {
  const node = await startNode({ port: 0, dataDir });
  running.push(node);
  return node;
}

async function kill(node: RunningNode): Promise<void> {
  await node.stop();
  running.splice(running.indexOf(node), 1);
}

async function seedSession(
  dataDir: string,
  sessionId: string,
  policyDigest: string,
): Promise<void> {
  const store = createSqliteSessionStore(path.join(dataDir, "sessions.sqlite"));
  try {
    const saved = await store.put(
      {
        sessionId: asSessionId(sessionId),
        version: 1,
        policyDigest,
        recentMessages: [{ role: "user", text: "local only" }],
        updatedAtMs: Date.now(),
      },
      0,
    );
    expect(saved.ok).toBe(true);
  } finally {
    store.close();
  }
}

describe("kill-node checkpoint failover", () => {
  it("F6: chat on B, kill B, continue the same session on a fresh A", async () => {
    const sessionId = `session_${randomUUID()}`;
    const stateDir = await tempDataDir();
    const nodeB = await start(await tempDataDir());

    const firstAnswer = await chat({
      url: nodeB.baseUrl,
      message: "hello world",
      sessionId,
      stateDir,
    });
    expect(firstAnswer).toBe("hello world");

    const checkpoint = await fetchCheckpoint(nodeB.baseUrl, sessionId);
    const bNodeId = (await (await fetch(`${nodeB.baseUrl}/health`)).json()) as {
      nodeId: string;
    };
    expect(checkpoint).toMatchObject({
      protocol: "mesh/1",
      sessionId,
      version: 1,
      issuerNodeId: bNodeId.nodeId,
      recentMessages: [
        { role: "user", text: "hello world" },
        { role: "assistant", text: "hello world" },
      ],
    });
    expect(checkpoint?.issuerPublicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(checkpoint?.signature).toMatch(/^[0-9a-f]{128}$/);

    await kill(nodeB);
    await expect(
      chat({ url: nodeB.baseUrl, message: "next turn", sessionId, stateDir }),
    ).rejects.toThrow();

    const dataDirA = await tempDataDir();
    const nodeA = await start(dataDirA);
    await rehydrate(nodeA.baseUrl, defined(checkpoint));

    const secondAnswer = await chat({
      url: nodeA.baseUrl,
      message: "next turn",
      sessionId,
      stateDir,
    });
    expect(secondAnswer).toBe("next turn");

    const continued = await fetchCheckpoint(nodeA.baseUrl, sessionId);
    expect(continued).toMatchObject({
      sessionId,
      version: 2,
      policyDigest: defined(checkpoint).policyDigest,
      issuerNodeId: ((await (await fetch(`${nodeA.baseUrl}/health`)).json()) as { nodeId: string })
        .nodeId,
      recentMessages: [
        { role: "user", text: "hello world" },
        { role: "assistant", text: "hello world" },
        { role: "user", text: "next turn" },
        { role: "assistant", text: "next turn" },
      ],
    });

    await kill(nodeA);
    const storeA = createSqliteSessionStore(path.join(dataDirA, "sessions.sqlite"));
    try {
      const record = await storeA.get(asSessionId(sessionId));
      expect(record?.recentMessages).toEqual(defined(continued).recentMessages);
      expect(record?.policyDigest).toBe(defined(checkpoint).policyDigest);
    } finally {
      storeA.close();
    }
  });

  it("F4: a node refuses a checkpoint that disagrees with its local session policy", async () => {
    const sessionId = `session_${randomUUID()}`;
    const nodeB = await start(await tempDataDir());
    await chat({ url: nodeB.baseUrl, message: "hello world", sessionId });
    const checkpoint = defined(await fetchCheckpoint(nodeB.baseUrl, sessionId));

    const dataDirA = await tempDataDir();
    await seedSession(dataDirA, sessionId, await computePolicyDigest({ localOnly: true }));
    const nodeA = await start(dataDirA);

    const response = await fetch(`${nodeA.baseUrl}/v1/sessions/rehydrate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(checkpoint),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: MeshErrorCode.PolicyDeny },
    });
    await expect(rehydrate(nodeA.baseUrl, checkpoint)).rejects.toThrow(/POLICY_DENY/);
  });

  it("F8: the replacement node refuses an envelope B already acknowledged", async () => {
    const sessionId = `session_${randomUUID()}`;
    const nodeB = await start(await tempDataDir());
    const envelope = await signEnvelope(sessionId, "hello world");

    const first = await execute(nodeB.baseUrl, envelope);
    expect(first.at(-1)).toMatchObject({ type: "checkpoint" });

    const checkpoint = defined(await fetchCheckpoint(nodeB.baseUrl, sessionId));
    expect(checkpoint.consumedMessages).toEqual([
      {
        sender: envelope.sender,
        messageId: envelope.messageId,
        expiresAtMs: envelope.expiresAtMs,
      },
    ]);
    await kill(nodeB);

    const nodeA = await start(await tempDataDir());
    await rehydrate(nodeA.baseUrl, checkpoint);

    await expect(execute(nodeA.baseUrl, envelope)).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: { code: MeshErrorCode.Replay, message: "duplicate message id" },
      },
    ]);
    const unchanged = await fetchCheckpoint(nodeA.baseUrl, sessionId);
    expect(unchanged).toEqual(checkpoint);
  });
});

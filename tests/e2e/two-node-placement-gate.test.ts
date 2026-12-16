import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asRequestId, asSessionId, MeshErrorCode } from "@mesh/domain";
import { createWebCryptoIdentity, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createSqliteSessionStore } from "@mesh/session-sqlite";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningNode, startNode } from "../../apps/mesh-node/src/start.js";
import { defined } from "../support/defined.js";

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

async function tempDataDir(): Promise<string> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), `mesh-${randomBytes(4).toString("hex")}-`));
  dataDirs.push(dataDir);
  return dataDir;
}

async function signEnvelope(
  identity: IdentityProvider,
  prompt: string,
  sessionId = `session_${randomUUID()}`,
  messageId = `msg_${randomUUID()}`,
): Promise<Envelope> {
  const policy = { localOnly: false };
  const issuedAtMs = Date.now();
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId,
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

async function executeAgainst(baseUrl: string, envelope: Envelope): Promise<ExecutionEvent[]> {
  const transport = createHttpPeerTransport();
  try {
    const connection = await transport.dial(baseUrl);
    const events: ExecutionEvent[] = [];
    for await (const event of connection.execute(envelope)) {
      events.push(event);
    }
    return events;
  } finally {
    await transport.close();
  }
}

describe("static two-node placement", () => {
  it("gateway forwards to worker; client receives PONG! and only worker persists PING!", async () => {
    const workerDir = await tempDataDir();
    const gatewayDir = await tempDataDir();
    const worker = await start({ port: 0, dataDir: workerDir });
    const gateway = await start({
      port: 0,
      dataDir: gatewayDir,
      peers: [{ baseUrl: worker.baseUrl }],
    });

    const sessionId = `session_${randomUUID()}`;
    const identity = await createWebCryptoIdentity();
    const envelope = await signEnvelope(identity, "PING!", sessionId);
    const events = await executeAgainst(gateway.baseUrl, envelope);

    expect(events.map((event) => event.type)).toEqual([
      "accepted",
      "token",
      "completed",
      "checkpoint",
    ]);
    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);

    await stopNodes();
    const workerStore = createSqliteSessionStore(path.join(workerDir, "sessions.sqlite"));
    const gatewayStore = createSqliteSessionStore(path.join(gatewayDir, "sessions.sqlite"));
    try {
      await expect(workerStore.get(asSessionId(sessionId))).resolves.toMatchObject({
        recentMessages: [
          { role: "user", text: "PING!" },
          { role: "assistant", text: "PONG!" },
        ],
      });
      await expect(gatewayStore.get(asSessionId(sessionId))).resolves.toBeNull();
    } finally {
      workerStore.close();
      gatewayStore.close();
    }
  });

  it("gateway skips a dead peer and succeeds via the second live worker", async () => {
    const workerDir = await tempDataDir();
    const gatewayDir = await tempDataDir();
    const worker = await start({ port: 0, dataDir: workerDir });
    const gateway = await start({
      port: 0,
      dataDir: gatewayDir,
      peers: [{ baseUrl: "http://127.0.0.1:19999" }, { baseUrl: worker.baseUrl }],
    });

    const identity = await createWebCryptoIdentity();
    const envelope = await signEnvelope(identity, "PING!");
    const events = await executeAgainst(gateway.baseUrl, envelope);

    expect(events.map((event) => event.type)).toEqual([
      "accepted",
      "token",
      "completed",
      "checkpoint",
    ]);
    expect(events.filter((e) => e.type === "token").map((e) => e.text)).toEqual(["PONG!"]);
  });

  it("duplicate envelope to gateway is rejected as REPLAY over HTTP", async () => {
    const workerDir = await tempDataDir();
    const gatewayDir = await tempDataDir();
    const worker = await start({ port: 0, dataDir: workerDir });
    const gateway = await start({
      port: 0,
      dataDir: gatewayDir,
      peers: [{ baseUrl: worker.baseUrl }],
    });

    const sessionId = `session_${randomUUID()}`;
    const identity = await createWebCryptoIdentity();
    const envelope = await signEnvelope(identity, "PING!", sessionId);

    const first = await executeAgainst(gateway.baseUrl, envelope);
    expect(first.at(-1)).toMatchObject({ type: "checkpoint" });

    const second = await executeAgainst(gateway.baseUrl, envelope);
    expect(second).toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: { code: MeshErrorCode.Replay, message: "duplicate message id" },
      },
    ]);

    await stopNodes();
    const workerStore = createSqliteSessionStore(path.join(workerDir, "sessions.sqlite"));
    try {
      const record = await workerStore.get(asSessionId(sessionId));
      expect(record?.recentMessages.filter((message) => message.role === "user")).toHaveLength(1);
    } finally {
      workerStore.close();
    }
  });
});

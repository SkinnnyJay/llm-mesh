/**
 * M5 gate — trust profiles decide where private work may run:
 *   client → gateway (admit + place) → worker (execute) — or nowhere at all.
 *
 * P4: gateway whose only peer is public + private chat → POLICY_DENY, no dial
 * P5: gateway with an owned peer + private chat → forwards to the owned worker
 * P6: a public peer still receives normal (non-private) work
 */

import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createWebCryptoIdentity, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type DataPolicy,
  type Envelope,
  type SignableEnvelope,
  type ExecutionEvent,
} from "@mesh/protocol";
import { createSqliteSessionStore } from "@mesh/session-sqlite";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterEach, describe, expect, it } from "vitest";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const PRIVATE_POLICY: DataPolicy = { localOnly: false, sensitivity: "private" };
const NORMAL_POLICY: DataPolicy = { localOnly: false };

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

async function tempDataDir(): Promise<string> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-m5-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

async function signEnvelope(
  identity: IdentityProvider,
  prompt: string,
  sessionId: string,
  policy: DataPolicy,
): Promise<Envelope> {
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
    sessionId: asSessionId(sessionId),
    requestId: asRequestId(`req_${randomUUID()}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
  };
  const signature = await identity.sign(canonicalBytes(unsigned));
  return { ...unsigned, signature: Buffer.from(signature).toString("hex") };
}

async function chatAgainst(
  baseUrl: string,
  prompt: string,
  sessionId: string,
  policy: DataPolicy,
): Promise<ExecutionEvent[]> {
  const envelope = await signEnvelope(
    await createWebCryptoIdentity(),
    prompt,
    sessionId,
    policy,
  );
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

async function readSession(dataDir: string, sessionId: string) {
  const store = createSqliteSessionStore(path.join(dataDir, "sessions.sqlite"));
  try {
    return await store.get(asSessionId(sessionId));
  } finally {
    store.close();
  }
}

describe("M5 gate — private work never reaches a public node", () => {
  it("P4: denies private work when the gateway's only peer is public", async () => {
    const workerDir = await tempDataDir();
    const gatewayDir = await tempDataDir();
    const worker = await start({ port: 0, dataDir: workerDir });
    const gateway = await start({
      port: 0,
      dataDir: gatewayDir,
      peers: [{ baseUrl: worker.baseUrl, trustProfile: "public" }],
    });

    const sessionId = `session_${randomUUID()}`;
    const events = await chatAgainst(gateway.baseUrl, "PING!", sessionId, PRIVATE_POLICY);

    expect(events).toEqual([
      {
        requestId: expect.any(String),
        sequence: 0,
        type: "failed",
        error: {
          code: MeshErrorCode.PolicyDeny,
          message: "no owned peer for private work",
        },
      },
    ]);

    await stopNodes();
    // The public worker never saw the prompt, and the gateway did not quietly
    // run it locally instead.
    await expect(readSession(workerDir, sessionId)).resolves.toBeNull();
    await expect(readSession(gatewayDir, sessionId)).resolves.toBeNull();
  });

  it("P5: forwards private work to an owned peer", async () => {
    const workerDir = await tempDataDir();
    const gatewayDir = await tempDataDir();
    const worker = await start({ port: 0, dataDir: workerDir });
    const gateway = await start({
      port: 0,
      dataDir: gatewayDir,
      peers: [{ baseUrl: worker.baseUrl, trustProfile: "owned" }],
    });

    const sessionId = `session_${randomUUID()}`;
    const events = await chatAgainst(gateway.baseUrl, "PING!", sessionId, PRIVATE_POLICY);

    expect(events.map((event) => event.type)).toEqual([
      "accepted",
      "token",
      // The fake reports usage like a real model (ADR 0026).
      "usage",
      "completed",
      "checkpoint",
    ]);

    await stopNodes();
    await expect(readSession(workerDir, sessionId)).resolves.toMatchObject({
      recentMessages: [
        { role: "user", text: "PING!" },
        { role: "assistant", text: "PONG!" },
      ],
    });
  });

  it("P6: a public peer still receives normal work", async () => {
    const workerDir = await tempDataDir();
    const gatewayDir = await tempDataDir();
    const worker = await start({ port: 0, dataDir: workerDir });
    const gateway = await start({
      port: 0,
      dataDir: gatewayDir,
      peers: [{ baseUrl: worker.baseUrl, trustProfile: "public" }],
    });

    const sessionId = `session_${randomUUID()}`;
    const events = await chatAgainst(gateway.baseUrl, "PING!", sessionId, NORMAL_POLICY);

    expect(
      events.filter((event) => event.type === "token").map((event) => event.text),
    ).toEqual(["PONG!"]);

    await stopNodes();
    await expect(readSession(workerDir, sessionId)).resolves.toMatchObject({
      recentMessages: [
        { role: "user", text: "PING!" },
        { role: "assistant", text: "PONG!" },
      ],
    });
  });
});

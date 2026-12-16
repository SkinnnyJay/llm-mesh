import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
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
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningNode, startNode } from "../../apps/mesh-node/src/start.js";
import { defined } from "../support/defined.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await defined(running.pop()).stop();
  }
  while (servers.length > 0) {
    const server = defined(servers.pop());
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (dataDirs.length > 0) {
    await rm(defined(dataDirs.pop()), { recursive: true, force: true });
  }
});

async function tempDataDir(): Promise<string> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-refusal-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

async function startRefusingPeer(): Promise<{ baseUrl: string; executeAttempts: () => number }> {
  let executeAttempts = 0;
  const server = createServer((request, response) => {
    if (request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, nodeId: "refuser" }));
      return;
    }
    if (request.url === "/v1/execute") {
      executeAttempts += 1;
    }
    response.writeHead(400, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        error: {
          code: MeshErrorCode.SchemaInvalid,
          message: "invalid envelope",
        },
      }),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a TCP address");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    executeAttempts: () => executeAttempts,
  };
}

async function signEnvelope(identity: IdentityProvider, prompt: string): Promise<Envelope> {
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

describe("a refusing peer is skipped, not fatal", () => {
  it("routes around a peer that rejects the envelope and the next worker serves it", async () => {
    const refuser = await startRefusingPeer();
    const workerDir = await tempDataDir();
    const gatewayDir = await tempDataDir();
    const worker = await startNode({ port: 0, dataDir: workerDir });
    running.push(worker);
    const gateway = await startNode({
      port: 0,
      dataDir: gatewayDir,
      peers: [{ baseUrl: refuser.baseUrl }, { baseUrl: worker.baseUrl }],
    });
    running.push(gateway);

    const identity = await createWebCryptoIdentity();
    const events = await executeAgainst(gateway.baseUrl, await signEnvelope(identity, "PING!"));

    expect(refuser.executeAttempts()).toBe(1);
    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
    expect(events.some((event) => event.type === "failed")).toBe(false);
  });
});

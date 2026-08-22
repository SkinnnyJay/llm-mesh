/**
 * G0 gate — a peer that *refuses* is routed around, not treated as fatal.
 *
 * The motivating case is a mixed-version mesh: a node that predates a new
 * optional envelope field rejects the envelope with 400 SCHEMA_INVALID. Before
 * this gate the gateway turned that into EXECUTOR_UNAVAILABLE and gave up
 * without trying the next candidate, so one stale peer at the head of the list
 * killed every request instead of failing over.
 *
 * The refuser answers /health so it survives the liveness probe and is refused
 * at execute — otherwise the gateway would skip it for the wrong reason and
 * this gate would pass without proving anything.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createWebCryptoIdentity, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type SignableEnvelope,
  type ExecutionEvent,
} from "@mesh/protocol";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterEach, describe, expect, it } from "vitest";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()!.stop();
  }
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

async function tempDataDir(): Promise<string> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-refusal-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

/** Stands in for a peer that answers, is healthy, and says no. */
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

async function signEnvelope(
  identity: IdentityProvider,
  prompt: string,
): Promise<Envelope> {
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

async function executeAgainst(
  baseUrl: string,
  envelope: Envelope,
): Promise<ExecutionEvent[]> {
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

describe("G0 gate — a refusing peer is skipped, not fatal", () => {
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
    const events = await executeAgainst(
      gateway.baseUrl,
      await signEnvelope(identity, "PING!"),
    );

    // The refuser was genuinely tried — otherwise the probe skipped it and
    // this proves nothing about refusal handling.
    expect(refuser.executeAttempts()).toBe(1);
    expect(
      events.filter((event) => event.type === "token").map((event) => event.text),
    ).toEqual(["PONG!"]);
    expect(events.some((event) => event.type === "failed")).toBe(false);
  });
});

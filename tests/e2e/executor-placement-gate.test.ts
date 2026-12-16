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
  while (running.length > 0) await defined(running.pop()).stop();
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
    path.join(os.tmpdir(), `mesh-placement-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

async function startDecoyPeer(options: { executors: string[]; capabilities?: boolean }): Promise<{
  baseUrl: string;
  executeAttempts: () => number;
  capabilityRequests: () => number;
}> {
  let executeAttempts = 0;
  let capabilityRequests = 0;
  const server = createServer((request, response) => {
    if (request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, nodeId: "decoy" }));
      return;
    }
    if (request.url === "/v1/capabilities") {
      capabilityRequests += 1;
      if (options.capabilities === false) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "INTERNAL", message: "no" } }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          protocol: "mesh/1",
          nodeId: "node_decoy",
          executors: options.executors,
          trustProfile: "owned",
        }),
      );
      return;
    }
    if (request.url === "/v1/execute") executeAttempts += 1;
    response.writeHead(400, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        error: { code: MeshErrorCode.SchemaInvalid, message: "wrong executor" },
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
    capabilityRequests: () => capabilityRequests,
  };
}

async function signEnvelope(
  identity: IdentityProvider,
  prompt: string,
  executor?: string,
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
    payload: { prompt, policy, ...(executor === undefined ? {} : { executor }) },
  };
  const signature = await identity.sign(canonicalBytes(unsigned));
  return { ...unsigned, signature: Buffer.from(signature).toString("hex") };
}

async function executeAgainst(baseUrl: string, envelope: Envelope): Promise<ExecutionEvent[]> {
  const transport = createHttpPeerTransport();
  try {
    const connection = await transport.dial(baseUrl);
    const events: ExecutionEvent[] = [];
    for await (const event of connection.execute(envelope)) events.push(event);
    return events;
  } finally {
    await transport.close();
  }
}

async function gatewayOver(
  peerUrls: string[],
): Promise<{ gateway: RunningNode; worker: RunningNode }> {
  const worker = await startNode({ port: 0, dataDir: await tempDataDir() });
  running.push(worker);
  const gateway = await startNode({
    port: 0,
    dataDir: await tempDataDir(),
    peers: [...peerUrls, worker.baseUrl].map((baseUrl) => ({ baseUrl })),
  });
  running.push(gateway);
  return { gateway, worker };
}

describe("placement prefers a peer that runs the requested executor", () => {
  it("skips a healthy peer that does not run the named kind", async () => {
    const decoy = await startDecoyPeer({ executors: ["ollama"] });
    const { gateway } = await gatewayOver([decoy.baseUrl]);

    const identity = await createWebCryptoIdentity();
    const events = await executeAgainst(
      gateway.baseUrl,
      await signEnvelope(identity, "PING!", "fake"),
    );

    expect(decoy.capabilityRequests()).toBeGreaterThan(0);
    expect(decoy.executeAttempts()).toBe(0);
    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
  });

  it("does not ask when the request names no executor", async () => {
    const decoy = await startDecoyPeer({ executors: ["ollama"] });
    const { gateway } = await gatewayOver([decoy.baseUrl]);

    const identity = await createWebCryptoIdentity();
    await executeAgainst(gateway.baseUrl, await signEnvelope(identity, "PING!"));

    expect(decoy.capabilityRequests()).toBe(0);
    expect(decoy.executeAttempts()).toBe(1);
  });

  it("still tries a peer whose capabilities it could not read", async () => {
    const decoy = await startDecoyPeer({ executors: ["fake"], capabilities: false });
    const gateway = await startNode({
      port: 0,
      dataDir: await tempDataDir(),
      peers: [{ baseUrl: decoy.baseUrl }],
    });
    running.push(gateway);

    const identity = await createWebCryptoIdentity();
    await executeAgainst(gateway.baseUrl, await signEnvelope(identity, "PING!", "fake"));

    expect(decoy.capabilityRequests()).toBeGreaterThan(0);
    expect(decoy.executeAttempts()).toBe(1);
  });
});

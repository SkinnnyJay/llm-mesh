/**
 * G1 gate — a gateway asks its peers what they run and routes accordingly.
 *
 * The unit tests prove `selectPeers` ranks correctly and that a node probes;
 * this proves the probe is a real HTTP call to `/v1/capabilities` that changes
 * which node gets the work. Placement is only useful if the wiring survives
 * the trip through config, transport, and the node's own option forwarding —
 * the seam where this project has lost a parameter more than once.
 *
 * The decoy sits at the head of the peer list and answers /health, so a
 * gateway that ignored capabilities would forward to it. It answers
 * /v1/execute with a refusal that would be routed around, which is exactly
 * why the assertion is on the *attempt count*: without it the request would
 * still succeed and the gate would prove nothing.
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
  type ExecutionEvent,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterEach, describe, expect, it } from "vitest";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.stop();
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
    path.join(os.tmpdir(), `mesh-placement-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

/**
 * A healthy peer that runs the wrong executor. Real enough to pass the
 * liveness probe and answer for itself, which is the only way it can be
 * skipped for the right reason.
 */
async function startDecoyPeer(options: {
  executors: string[];
  capabilities?: boolean;
}): Promise<{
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

async function executeAgainst(
  baseUrl: string,
  envelope: Envelope,
): Promise<ExecutionEvent[]> {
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

describe("G1 gate — placement prefers a peer that runs the requested executor", () => {
  it("skips a healthy peer that does not run the named kind", async () => {
    const decoy = await startDecoyPeer({ executors: ["ollama"] });
    const { gateway } = await gatewayOver([decoy.baseUrl]);

    const identity = await createWebCryptoIdentity();
    const events = await executeAgainst(
      gateway.baseUrl,
      await signEnvelope(identity, "PING!", "fake"),
    );

    expect(decoy.capabilityRequests()).toBeGreaterThan(0);
    // Never dialled: skipped on what it said, not on a refusal after the fact.
    expect(decoy.executeAttempts()).toBe(0);
    expect(
      events.filter((event) => event.type === "token").map((event) => event.text),
    ).toEqual(["PONG!"]);
  });

  it("does not ask when the request names no executor", async () => {
    const decoy = await startDecoyPeer({ executors: ["ollama"] });
    const { gateway } = await gatewayOver([decoy.baseUrl]);

    const identity = await createWebCryptoIdentity();
    await executeAgainst(gateway.baseUrl, await signEnvelope(identity, "PING!"));

    expect(decoy.capabilityRequests()).toBe(0);
    // Unchanged behaviour: list order decides, so the decoy is tried first.
    expect(decoy.executeAttempts()).toBe(1);
  });

  it("still tries a peer whose capabilities it could not read", async () => {
    // A peer that cannot answer is unknown, not incapable — dropping it would
    // break every mesh whose peers predate the capabilities endpoint. It is
    // the only candidate here on purpose: with a peer that *does* answer in
    // the list, the known match outranks it and the gate would pass without
    // ever showing the unprobed peer was still eligible.
    const decoy = await startDecoyPeer({ executors: ["fake"], capabilities: false });
    const gateway = await startNode({
      port: 0,
      dataDir: await tempDataDir(),
      peers: [{ baseUrl: decoy.baseUrl }],
    });
    running.push(gateway);

    const identity = await createWebCryptoIdentity();
    await executeAgainst(
      gateway.baseUrl,
      await signEnvelope(identity, "PING!", "fake"),
    );

    expect(decoy.capabilityRequests()).toBeGreaterThan(0);
    expect(decoy.executeAttempts()).toBe(1);
  });
});

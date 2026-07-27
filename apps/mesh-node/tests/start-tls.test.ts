/**
 * TLS-specific tests for startNode. This file deliberately sets
 * NODE_TLS_REJECT_UNAUTHORIZED=0 so that self-signed test certs are accepted
 * by globalThis.fetch. It is isolated in its own fork (vitest pool:"forks")
 * so the flag does not bleed into other test files.
 */
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

import { execSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asRequestId, asSessionId } from "@mesh/domain";
import { createWebCryptoIdentity } from "@mesh/identity";
import {
  buildSignableEnvelope,
  canonicalBytes,
  computePolicyDigest,
  type ExecutionEvent,
} from "@mesh/protocol";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startNode, type RunningNode } from "../src/start.js";

let tlsCertPath: string;
let tlsKeyPath: string;
let tlsTmpDir: string;

const running: RunningNode[] = [];
const dataDirs: string[] = [];

beforeAll(async () => {
  tlsTmpDir = await mkdtemp(path.join(os.tmpdir(), "mesh-tls-"));
  tlsCertPath = path.join(tlsTmpDir, "cert.pem");
  tlsKeyPath = path.join(tlsTmpDir, "key.pem");
  execSync(
    `openssl req -x509 -newkey rsa:2048 -keyout ${tlsKeyPath} -out ${tlsCertPath} -days 1 -nodes -subj "/CN=localhost"`,
    { stdio: "ignore" },
  );
});

afterAll(async () => {
  while (running.length > 0) {
    await running.pop()!.stop();
  }
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
  await rm(tlsTmpDir, { recursive: true, force: true });
});

async function start(options: Parameters<typeof startNode>[0]): Promise<RunningNode> {
  const node = await startNode(options);
  running.push(node);
  return node;
}

async function tempDataDir(): Promise<string> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-node-tls-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

async function executeAgainstTls(baseUrl: string, prompt: string): Promise<ExecutionEvent[]> {
  const identity = await createWebCryptoIdentity();
  const policy = { localOnly: false };
  const issuedAtMs = Date.now();
  const unsigned = {
    protocol: "mesh/1" as const,
    messageId: `msg_${randomUUID()}`,
    sender: await identity.getNodeId(),
    senderPublicKey: Buffer.from(await identity.getPublicKey()).toString("hex"),
    payloadType: "chat" as const,
    issuedAtMs,
    expiresAtMs: issuedAtMs + 60_000,
    nonce: randomUUID(),
    sessionId: asSessionId(`session_${randomUUID()}`),
    requestId: asRequestId(`req_${randomUUID()}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
  };
  const signature = await identity.sign(canonicalBytes(buildSignableEnvelope(unsigned)));
  const envelope = { ...unsigned, signature: Buffer.from(signature).toString("hex") };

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

describe("startNode TLS", () => {
  it("non-loopback host 0.0.0.0 without TLS or --insecure still throws", async () => {
    await expect(
      startNode({ host: "0.0.0.0", insecure: false, port: 0, dataDir: await tempDataDir() }),
    ).rejects.toThrow("refusing non-loopback cleartext bind");
  });

  it("allows non-loopback bind when TLS cert and key are provided (no --insecure needed)", async () => {
    const node = await start({
      host: "0.0.0.0",
      port: 0,
      dataDir: await tempDataDir(),
      tlsCertPath,
      tlsKeyPath,
      allowOpenRehydrate: true,
    });

    expect(node.baseUrl).toMatch(/^https:\/\//);
  });

  it("chat against https://127.0.0.1:... with self-signed cert returns PONG!", async () => {
    const node = await start({
      host: "127.0.0.1",
      port: 0,
      dataDir: await tempDataDir(),
      tlsCertPath,
      tlsKeyPath,
    });

    expect(node.baseUrl).toMatch(/^https:\/\/127\.0\.0\.1:/);

    const events = await executeAgainstTls(node.baseUrl, "PING!");

    expect(events.filter((e) => e.type === "token").map((e) => (e as Extract<ExecutionEvent, { type: "token" }>).text)).toEqual([
      "PONG!",
    ]);
  });
});

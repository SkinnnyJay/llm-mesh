import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { asRequestId, asSessionId, defined } from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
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

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  while (sockets.length > 0) defined(sockets.pop()).destroy();
  while (running.length > 0) await defined(running.pop()).stop();
  while (dataDirs.length > 0) await rm(defined(dataDirs.pop()), { recursive: true, force: true });
});

const CAP = 32;

/**
 * Memory still reachable after a full collection, so allocator slack and
 * garbage do not count. `external` is included because request bodies are
 * Buffers: they live outside the V8 heap, so `heapUsed` alone misses a leak of
 * them (`external` already contains `arrayBuffers`).
 */
function retainedMemory(): number {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  collect();
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
}

async function node(options: { maxConnections?: number } = {}): Promise<RunningNode> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-hostile-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  const started = await startNode({ port: 0, dataDir, ...options });
  running.push(started);
  return started;
}

async function signed(
  identity: IdentityProvider,
  overrides: { issuedAtMs?: number; expiresAtMs?: number } = {},
): Promise<Envelope> {
  const policy = { localOnly: false };
  const issuedAtMs = overrides.issuedAtMs ?? Date.now();
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: `msg_${randomUUID()}`,
    sender: await identity.getNodeId(),
    senderPublicKey: Buffer.from(await identity.getPublicKey()).toString("hex"),
    payloadType: "chat",
    issuedAtMs,
    expiresAtMs: overrides.expiresAtMs ?? issuedAtMs + 60_000,
    nonce: randomUUID(),
    sessionId: asSessionId(`session_${randomUUID()}`),
    requestId: asRequestId(`req_${randomUUID()}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: "PING!", policy },
  };
  const signature = Buffer.from(await identity.sign(canonicalBytes(unsigned))).toString("hex");
  return { ...unsigned, signature };
}

async function execute(baseUrl: string, envelope: Envelope): Promise<ExecutionEvent[]> {
  const transport = createHttpPeerTransport();
  try {
    const events: ExecutionEvent[] = [];
    for await (const event of (await transport.dial(baseUrl)).execute(envelope)) {
      events.push(event);
    }
    return events;
  } catch (error) {
    const code = (error as { error?: { code?: string } }).error?.code ?? "THROWN";
    return [{ type: "failed", error: { code } } as unknown as ExecutionEvent];
  } finally {
    await transport.close();
  }
}

const served = (events: ExecutionEvent[]): boolean =>
  events.some((event) => event.type === "token" && event.text === "PONG!");

async function rawPost(baseUrl: string, body: string): Promise<number> {
  try {
    const response = await fetch(`${baseUrl}/v1/execute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    await response.body?.cancel();
    return response.status;
  } catch {
    return 0;
  }
}

describe("pressure — hostile traffic", () => {
  it("refuses a flood of bad requests and keeps serving", { timeout: 120_000 }, async () => {
    const target = await node();
    const attacker = await createIdentityFromSeed(randomBytes(32));
    const valid = await signed(attacker);
    const now = Date.now();

    const kinds: Array<() => Promise<boolean>> = [
      async () => (await rawPost(target.baseUrl, "{not json")) >= 400,
      async () => {
        const status = await rawPost(target.baseUrl, "x".repeat(2 * 1024 * 1024));
        return status === 0 || status >= 400;
      },
      async () => !served(await execute(target.baseUrl, { ...valid, signature: "0".repeat(128) })),
      async () =>
        !served(
          await execute(
            target.baseUrl,
            await signed(attacker, { issuedAtMs: now - 120_000, expiresAtMs: now - 60_000 }),
          ),
        ),
      async () =>
        !served(
          await execute(
            target.baseUrl,
            await signed(attacker, { expiresAtMs: Date.UTC(2099, 0, 1) }),
          ),
        ),
    ];

    const flood = async (waves: number): Promise<void> => {
      for (let wave = 0; wave < waves; wave += 1) {
        const refused = await Promise.all(
          Array.from({ length: 50 }, (_, i) => defined(kinds[i % kinds.length])()),
        );
        expect(refused.every(Boolean)).toBe(true);
      }
    };

    // One wave first, so connection pools and parser buffers are allocated
    // before the baseline and only steady-state growth is measured.
    await flood(1);
    const memoryBefore = retainedMemory();
    await flood(20);
    const grewBy = retainedMemory() - memoryBefore;

    expect((await fetch(`${target.baseUrl}/health`)).ok).toBe(true);
    const honest = await createIdentityFromSeed(randomBytes(32));
    expect(served(await execute(target.baseUrl, await signed(honest)))).toBe(true);
    // 1000 requests that each leaked a 1 MiB Buffer would retain about a gigabyte.
    expect(grewBy).toBeLessThan(64 * 1024 * 1024);
  });

  it("runs one envelope once when fifty copies arrive together", { timeout: 60_000 }, async () => {
    const target = await node();
    const envelope = await signed(await createIdentityFromSeed(randomBytes(32)));

    const results = await Promise.all(
      Array.from({ length: 50 }, () => execute(target.baseUrl, envelope)),
    );

    expect(results.filter(served)).toHaveLength(1);
  });

  it("serves an honest request while fifty connections stall", { timeout: 60_000 }, async () => {
    const target = await node();
    const { hostname, port } = new URL(target.baseUrl);
    const hungUp: Array<Promise<void>> = [];

    await Promise.all(
      Array.from(
        { length: 50 },
        () =>
          new Promise<void>((resolve, reject) => {
            const socket = connect(Number(port), hostname, () => {
              socket.write(
                "POST /v1/execute HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n",
              );
              resolve();
            });
            socket.on("error", reject);
            socket.resume();
            hungUp.push(new Promise((closed) => socket.on("close", () => closed())));
            sockets.push(socket);
          }),
      ),
    );
    const stalledAt = Date.now();

    const honest = await createIdentityFromSeed(randomBytes(32));
    expect(served(await execute(target.baseUrl, await signed(honest)))).toBe(true);
    expect(Date.now() - stalledAt).toBeLessThan(5_000);

    await Promise.all(hungUp);
    expect(Date.now() - stalledAt).toBeLessThan(15_000);
  });

  it("caps the connections the node holds", { timeout: 60_000 }, async () => {
    const target = await node({ maxConnections: CAP });
    const { hostname, port } = new URL(target.baseUrl);

    const outcomes = await Promise.all(
      Array.from(
        { length: 100 },
        () =>
          new Promise<boolean>((resolve) => {
            const socket = connect(Number(port), hostname, () => {
              socket.write("POST /v1/execute HTTP/1.1\r\nHost: x\r\n");
              setTimeout(() => resolve(!socket.destroyed), 300);
            });
            socket.on("error", () => {});
            socket.on("close", () => resolve(false));
            socket.resume();
            sockets.push(socket);
          }),
      ),
    );

    expect(outcomes.filter(Boolean).length).toBeLessThanOrEqual(CAP);
    expect(outcomes.filter(Boolean).length).toBeGreaterThan(0);

    while (sockets.length > 0) defined(sockets.pop()).destroy();
    const honest = await createIdentityFromSeed(randomBytes(32));
    let servedAgain = false;
    for (let attempt = 0; attempt < 40 && !servedAgain; attempt += 1) {
      servedAgain = served(await execute(target.baseUrl, await signed(honest)));
      if (!servedAgain) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(servedAgain).toBe(true);
  });
});

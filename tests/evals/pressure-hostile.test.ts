/**
 * Hostile traffic at volume, against a real node over real HTTP.
 *
 * The other pressure evals drive honest clients. These drive the requests a
 * public node actually receives from strangers, many at once, and check the
 * three things that have to survive them: every bad request is refused, the
 * node keeps serving an honest client, and memory does not grow with the
 * attack.
 *
 * L1: a flood of malformed, oversized, unsigned, expired and over-long
 *     envelopes is refused, and an honest request still succeeds afterwards
 * L2: one valid envelope sent fifty times at once over HTTP runs exactly once
 * L3: fifty connections that never finish their headers do not stop an
 *     honest request from being served, and the node closes all of them
 *     within its request timeout
 * L4: a hundred connections are held to the node's total connection cap,
 *     and it serves again once the attacker backs off
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { asRequestId, asSessionId } from "@mesh/domain";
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
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  while (sockets.length > 0) sockets.pop()!.destroy();
  while (running.length > 0) await running.pop()!.stop();
  while (dataDirs.length > 0) await rm(dataDirs.pop()!, { recursive: true, force: true });
});

/** L4's connection cap: well under the attack, well over what an honest client needs. */
const CAP = 32;

async function node(options: { maxConnections?: number } = {}): Promise<RunningNode> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), `mesh-hostile-${randomBytes(4).toString("hex")}-`));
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
    // A refusal before the stream starts surfaces as a thrown PeerRefusedError.
    const code = (error as { error?: { code?: string } }).error?.code ?? "THROWN";
    return [{ type: "failed", error: { code } } as unknown as ExecutionEvent];
  } finally {
    await transport.close();
  }
}

const served = (events: ExecutionEvent[]): boolean =>
  events.some((event) => event.type === "token" && event.text === "PONG!");

/**
 * The status a raw POST got, or 0 when the node hung up first. Hanging up on
 * an oversized upload before reading all of it is the refusal working, and the
 * client sees it as EPIPE.
 */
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
  it("L1: refuses a flood of bad requests and keeps serving", { timeout: 120_000 }, async () => {
    const target = await node();
    const attacker = await createIdentityFromSeed(randomBytes(32));
    const valid = await signed(attacker);
    const now = Date.now();

    const kinds: Array<() => Promise<boolean>> = [
      // Not JSON.
      async () => (await rawPost(target.baseUrl, "{not json")) >= 400,
      // Far over the body limit: refused, or hung up on mid-upload.
      async () => {
        const status = await rawPost(target.baseUrl, "x".repeat(2 * 1024 * 1024));
        return status === 0 || status >= 400;
      },
      // A tampered signature.
      async () =>
        !served(await execute(target.baseUrl, { ...valid, signature: "0".repeat(128) })),
      // Expired.
      async () =>
        !served(
          await execute(
            target.baseUrl,
            await signed(attacker, { issuedAtMs: now - 120_000, expiresAtMs: now - 60_000 }),
          ),
        ),
      // Valid until 2099.
      async () =>
        !served(
          await execute(
            target.baseUrl,
            await signed(attacker, { expiresAtMs: Date.UTC(2099, 0, 1) }),
          ),
        ),
    ];

    const rssBefore = process.memoryUsage().rss;
    for (let wave = 0; wave < 20; wave += 1) {
      const refused = await Promise.all(
        Array.from({ length: 50 }, (_, i) => kinds[i % kinds.length]!()),
      );
      expect(refused.every(Boolean)).toBe(true);
    }
    const grewBy = process.memoryUsage().rss - rssBefore;

    expect((await fetch(`${target.baseUrl}/health`)).ok).toBe(true);
    const honest = await createIdentityFromSeed(randomBytes(32));
    expect(served(await execute(target.baseUrl, await signed(honest)))).toBe(true);
    // A thousand refusals should cost the process close to nothing that it
    // keeps. Generous, because RSS also moves with the test's own allocations.
    expect(grewBy).toBeLessThan(256 * 1024 * 1024);
  });

  it("L2: runs one envelope once when fifty copies arrive together", { timeout: 60_000 }, async () => {
    const target = await node();
    const envelope = await signed(await createIdentityFromSeed(randomBytes(32)));

    const results = await Promise.all(
      Array.from({ length: 50 }, () => execute(target.baseUrl, envelope)),
    );

    expect(results.filter(served)).toHaveLength(1);
  });

  it("L3: serves an honest request while fifty connections stall", { timeout: 60_000 }, async () => {
    const target = await node();
    const { hostname, port } = new URL(target.baseUrl);
    const hungUp: Array<Promise<void>> = [];

    await Promise.all(
      Array.from(
        // Under the per-client cap: every client here is 127.0.0.1.
        { length: 50 },
        () =>
          new Promise<void>((resolve, reject) => {
            const socket = connect(Number(port), hostname, () => {
              // Headers that never end: the classic slowloris request.
              socket.write("POST /v1/execute HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n");
              resolve();
            });
            socket.on("error", reject);
            // Drain the server's 408, or the paused socket never sees it hang up.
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

    // The default request timeout is ten seconds, checked every second.
    await Promise.all(hungUp);
    expect(Date.now() - stalledAt).toBeLessThan(15_000);
  });

  it("L4: caps the connections the node holds", { timeout: 60_000 }, async () => {
    const target = await node({ maxConnections: CAP });
    const { hostname, port } = new URL(target.baseUrl);

    const outcomes = await Promise.all(
      Array.from(
        { length: 100 },
        () =>
          new Promise<boolean>((resolve) => {
            const socket = connect(Number(port), hostname, () => {
              socket.write("POST /v1/execute HTTP/1.1\r\nHost: x\r\n");
              // Still open after a moment means the node kept it.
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

    while (sockets.length > 0) sockets.pop()!.destroy();
    // The node frees a slot when it sees the close, which is not instant, so
    // retry rather than guess how long that takes.
    const honest = await createIdentityFromSeed(randomBytes(32));
    let servedAgain = false;
    for (let attempt = 0; attempt < 40 && !servedAgain; attempt += 1) {
      servedAgain = served(await execute(target.baseUrl, await signed(honest)));
      if (!servedAgain) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(servedAgain).toBe(true);
  });
});

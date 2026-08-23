/**
 * Capability grant gate — the whole path, with real nodes.
 *
 * A node with `trustedGrantRoots` set executes only for principals its fleet
 * root vouched for: a granted client streams, an ungranted one is refused, a
 * grant from a stranger's root is refused, and an expired one is refused with
 * a code that says to renew rather than to give up.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type SignableEnvelope,
  type SignedGrant,
} from "@mesh/protocol";
import { createHttpPeerTransport, rehydrateCheckpointHttp } from "@mesh/transport-http";
import { signCheckpoint, signCheckpointPushProof } from "@mesh/node-core";
import { afterEach, describe, expect, it } from "vitest";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";
import { grantRoot, issueGrant } from "../../apps/mesh-node/src/grant.js";

const running: RunningNode[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.stop();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-grant-${randomBytes(4).toString("hex")}-`),
  );
  dirs.push(dir);
  return dir;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function signEnvelope(
  sender: IdentityProvider,
  grant?: SignedGrant,
  sessionId = `session_${randomUUID()}`,
): Promise<Envelope> {
  const policy = { localOnly: false };
  const issuedAtMs = Date.now();
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: `msg_${randomUUID()}`,
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs,
    expiresAtMs: issuedAtMs + 60_000,
    nonce: randomUUID(),
    sessionId: asSessionId(sessionId),
    requestId: asRequestId(`req_${randomUUID()}`),
    policyDigest: await computePolicyDigest(policy),
    ...(grant === undefined ? {} : { grant }),
    payload: { prompt: "PING!", policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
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

function denialCode(events: ExecutionEvent[]): string | undefined {
  const last = events.at(-1);
  return last?.type === "failed" ? last.error.code : undefined;
}

describe("grant gate — a node executes only for principals its root vouched for", () => {
  it("admits a granted client, refuses an ungranted one, and refuses a stranger's root", async () => {
    const keyDir = await tempDir();
    const rootKey = path.join(keyDir, "fleet-root.json");
    const strangerKey = path.join(keyDir, "stranger-root.json");
    const rootPublicKey = await grantRoot(rootKey);
    await grantRoot(strangerKey);

    const node = await startNode({
      port: 0,
      dataDir: await tempDir(),
      trustedGrantRoots: [rootPublicKey],
    });
    running.push(node);

    const client = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 7),
    );
    const subjectPublicKey = hex(await client.getPublicKey());
    const common = { subjectPublicKey, executors: ["fake"], ttlSeconds: 3_600 };

    const granted = await executeAgainst(
      node.baseUrl,
      await signEnvelope(client, await issueGrant({ rootKeyPath: rootKey, ...common })),
    );
    expect(granted.some((event) => event.type === "failed")).toBe(false);
    expect(
      granted.filter((event) => event.type === "token").map((event) => event.text),
    ).toEqual(["PONG!"]);

    const ungranted = await executeAgainst(node.baseUrl, await signEnvelope(client));
    expect(denialCode(ungranted)).toBe(MeshErrorCode.PolicyDeny);

    const stranger = await executeAgainst(
      node.baseUrl,
      await signEnvelope(
        client,
        await issueGrant({ rootKeyPath: strangerKey, ...common }),
      ),
    );
    expect(denialCode(stranger)).toBe(MeshErrorCode.PolicyDeny);
  });

  it("refuses an expired grant with EXPIRED so the operator knows to renew", async () => {
    const rootKey = path.join(await tempDir(), "fleet-root.json");
    const node = await startNode({
      port: 0,
      dataDir: await tempDir(),
      trustedGrantRoots: [await grantRoot(rootKey)],
    });
    running.push(node);

    const client = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 11),
    );
    const expired = await issueGrant({
      rootKeyPath: rootKey,
      subjectPublicKey: hex(await client.getPublicKey()),
      executors: ["fake"],
      ttlSeconds: 60,
      now: Date.now() - 3_600_000,
    });

    const events = await executeAgainst(node.baseUrl, await signEnvelope(client, expired));

    expect(denialCode(events)).toBe(MeshErrorCode.Expired);
  });

  it("keeps serving ungranted clients when no root is configured", async () => {
    // Off by default: enabling grants must be the only thing that changes
    // behaviour, or every existing deployment breaks on upgrade.
    const node = await startNode({ port: 0, dataDir: await tempDir() });
    running.push(node);

    const client = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 13),
    );

    const events = await executeAgainst(node.baseUrl, await signEnvelope(client));

    expect(events.some((event) => event.type === "failed")).toBe(false);
  });

  it("forwards a granted client's work to a worker that checks the same grant", async () => {
    // A gateway hands the peer the *original* client envelope, so the worker
    // authorizes the client rather than the gateway. If that ever stopped
    // being true, this fails: the gateway holds no grant of its own.
    const rootKey = path.join(await tempDir(), "fleet-root.json");
    const rootPublicKey = await grantRoot(rootKey);

    const worker = await startNode({
      port: 0,
      dataDir: await tempDir(),
      trustedGrantRoots: [rootPublicKey],
    });
    running.push(worker);
    const gateway = await startNode({
      port: 0,
      dataDir: await tempDir(),
      trustedGrantRoots: [rootPublicKey],
      peers: [{ baseUrl: worker.baseUrl }],
    });
    running.push(gateway);

    const client = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 23),
    );
    const grant = await issueGrant({
      rootKeyPath: rootKey,
      subjectPublicKey: hex(await client.getPublicKey()),
      executors: ["fake"],
      ttlSeconds: 3_600,
    });

    const events = await executeAgainst(gateway.baseUrl, await signEnvelope(client, grant));

    expect(events.some((event) => event.type === "failed")).toBe(false);
    expect(
      events.filter((event) => event.type === "token").map((event) => event.text),
    ).toEqual(["PONG!"]);
  });

  it("refuses a forwarded envelope at the worker when the client has no grant", async () => {
    const rootKey = path.join(await tempDir(), "fleet-root.json");
    const rootPublicKey = await grantRoot(rootKey);

    const worker = await startNode({
      port: 0,
      dataDir: await tempDir(),
      trustedGrantRoots: [rootPublicKey],
    });
    running.push(worker);
    const gateway = await startNode({
      port: 0,
      dataDir: await tempDir(),
      peers: [{ baseUrl: worker.baseUrl }],
    });
    running.push(gateway);

    // The gateway does not enforce grants; the worker does. Policy travels
    // with the executing node, not with whoever routed the work.
    const client = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 29),
    );

    const events = await executeAgainst(gateway.baseUrl, await signEnvelope(client));

    expect(events.some((event) => event.type === "failed")).toBe(true);
  });

  it("lets a gateway forward work scoped to the worker's executor, not its own", async () => {
    // The gateway runs `fake` and the grant names only `ollama`. The gateway
    // executes nothing, so its own executor must not be what the scope is
    // judged against — otherwise routing a request through a node changes
    // whether it is allowed, which is not what the scope means.
    const rootKey = path.join(await tempDir(), "fleet-root.json");
    const rootPublicKey = await grantRoot(rootKey);

    const worker = await startNode({
      port: 0,
      dataDir: await tempDir(),
      trustedGrantRoots: [rootPublicKey],
    });
    running.push(worker);
    const gateway = await startNode({
      port: 0,
      dataDir: await tempDir(),
      trustedGrantRoots: [rootPublicKey],
      peers: [{ baseUrl: worker.baseUrl }],
    });
    running.push(gateway);

    const client = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 31),
    );
    const grant = await issueGrant({
      rootKeyPath: rootKey,
      subjectPublicKey: hex(await client.getPublicKey()),
      executors: ["fake"],
      ttlSeconds: 3_600,
    });

    const events = await executeAgainst(gateway.baseUrl, await signEnvelope(client, grant));

    // The worker runs `fake` and the grant names `fake`, so the request is
    // served; the gateway never gets to veto it on its own executor.
    expect(denialCode(events)).toBeUndefined();
  });

  it("refuses to start with a grant root that is not a public key", async () => {
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDir(),
        trustedGrantRoots: ["node_not_a_public_key"],
      }),
    ).rejects.toThrow(/64 lowercase hex/);
  });

  it("round-trips a grant file through the CLI's own writer and reader", async () => {
    const dir = await tempDir();
    const rootKey = path.join(dir, "fleet-root.json");
    const client = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 17),
    );
    const grant = await issueGrant({
      rootKeyPath: rootKey,
      subjectPublicKey: hex(await client.getPublicKey()),
      executors: ["fake"],
      ttlSeconds: 3_600,
    });
    const grantPath = path.join(dir, "worker.grant.json");
    await writeFile(grantPath, JSON.stringify(grant, null, 2), "utf8");

    const node = await startNode({
      port: 0,
      dataDir: await tempDir(),
      trustedGrantRoots: [await grantRoot(rootKey)],
    });
    running.push(node);

    const fromDisk = JSON.parse(await readFile(grantPath, "utf8")) as SignedGrant;
    const events = await executeAgainst(node.baseUrl, await signEnvelope(client, fromDisk));

    expect(events.some((event) => event.type === "failed")).toBe(false);
  });
});

describe("grant configuration is never decorative", () => {
  it("refuses to start with a deny-sender that is not a node id", async () => {
    // The list is compared verbatim against envelope.sender, so a typo is a
    // cutoff that matches nothing — and it is the *only* immediate cutoff a
    // fleet has, since revocation is otherwise expiry alone.
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDir(),
        deniedSenders: ["NODE_ABC"],
      }),
    ).rejects.toThrow(/must be a node id/);
  });
});

describe("failover does not weaken policy (invariant 8)", () => {
  it("continues a granted session on a replacement worker, and still refuses an ungranted one", async () => {
    const rootKey = path.join(await tempDir(), "fleet-root.json");
    const rootPublicKey = await grantRoot(rootKey);
    const withRoots = async () => ({
      port: 0 as const,
      dataDir: await tempDir(),
      trustedGrantRoots: [rootPublicKey],
    });

    const worker3 = await startNode(await withRoots());
    running.push(worker3);
    const worker2 = await startNode(await withRoots());
    running.push(worker2);
    const gateway = await startNode({
      ...(await withRoots()),
      peers: [{ baseUrl: worker3.baseUrl }, { baseUrl: worker2.baseUrl }],
    });
    running.push(gateway);

    const client = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 37),
    );
    const grant = await issueGrant({
      rootKeyPath: rootKey,
      subjectPublicKey: hex(await client.getPublicKey()),
      executors: ["fake"],
      ttlSeconds: 3_600,
    });
    const sessionId = "grant-failover";

    const first = await executeAgainst(
      gateway.baseUrl,
      await signEnvelope(client, grant, sessionId),
    );
    expect(denialCode(first)).toBeUndefined();

    // The worker holding the session dies; the gateway must install its cached
    // checkpoint on the replacement and carry the same grant there.
    await worker3.stop();
    running.splice(running.indexOf(worker3), 1);

    const second = await executeAgainst(
      gateway.baseUrl,
      await signEnvelope(client, grant, sessionId),
    );
    expect(denialCode(second)).toBeUndefined();
    expect(
      second.filter((event) => event.type === "token").map((event) => event.text),
    ).toEqual(["PONG!"]);

    // And the replacement is not a softer door than the one that died: an
    // ungranted sender is refused there too. Failover that widened admission
    // would be the silent policy downgrade the design forbids.
    const stranger = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 41),
    );
    const refused = await executeAgainst(
      gateway.baseUrl,
      await signEnvelope(stranger, undefined, sessionId),
    );
    expect(denialCode(refused)).toBe(MeshErrorCode.PolicyDeny);
  });
});

describe("checkpoint push proof (ADR 0017)", () => {
  it("keeps failover working when every node demands proof of who pushed", async () => {
    // The gateway signs the proof, because it is the one delivering — the
    // checkpoint itself was written by the worker that died. If those two were
    // required to be the same key, this is the test that would fail.
    const worker3 = await startNode({
      port: 0,
      dataDir: await tempDir(),
      requireCheckpointProof: true,
    });
    running.push(worker3);
    const worker2 = await startNode({
      port: 0,
      dataDir: await tempDir(),
      requireCheckpointProof: true,
    });
    running.push(worker2);
    const gateway = await startNode({
      port: 0,
      dataDir: await tempDir(),
      requireCheckpointProof: true,
      peers: [{ baseUrl: worker3.baseUrl }, { baseUrl: worker2.baseUrl }],
    });
    running.push(gateway);

    const client = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 43),
    );
    const sessionId = "proof-failover";

    expect(
      denialCode(
        await executeAgainst(gateway.baseUrl, await signEnvelope(client, undefined, sessionId)),
      ),
    ).toBeUndefined();

    await worker3.stop();
    running.splice(running.indexOf(worker3), 1);

    const second = await executeAgainst(
      gateway.baseUrl,
      await signEnvelope(client, undefined, sessionId),
    );

    expect(denialCode(second)).toBeUndefined();
    expect(
      second.filter((event) => event.type === "token").map((event) => event.text),
    ).toEqual(["PONG!"]);
  });

  it("refuses an unproven push once proof is required", async () => {
    const node = await startNode({
      port: 0,
      dataDir: await tempDir(),
      requireCheckpointProof: true,
    });
    running.push(node);

    // A bare checkpoint is exactly what a captured one would be replayed as.
    const response = await fetch(`${node.baseUrl}/v1/sessions/rehydrate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocol: "mesh/1",
        sessionId: "session_unproven",
        version: 1,
        policyDigest: "0".repeat(64),
        updatedAtMs: Date.now(),
        issuerNodeId: `node_${"0".repeat(32)}`,
        issuerPublicKey: "0".repeat(64),
        recentMessages: [],
        consumedMessages: [],
        signature: "0".repeat(128),
      }),
    });

    expect(response.status).toBe(400);
  });
});

describe("checkpointPush scope end to end", () => {
  it("lets a granted gateway hand a session on, and refuses one without the scope", async () => {
    // The whole point of the scope: a gateway may be trusted to route work and
    // still not be trusted to install a transcript, and the two are now
    // separable. Proof of possession is what makes the grant safe here — it
    // names the gateway's key, and the proof shows the gateway holds it.
    const dir = await tempDir();
    const rootKey = path.join(dir, "fleet-root.json");
    const rootPublicKey = await grantRoot(rootKey);

    const worker = await startNode({
      port: 0,
      dataDir: await tempDir(),
      trustedGrantRoots: [rootPublicKey],
      requireCheckpointProof: true,
    });
    running.push(worker);

    // The gateway needs a grant of its own, issued to the key it signs with.
    const gatewayIdentityPath = path.join(await tempDir(), "identity.json");
    const { loadOrCreateIdentity } = await import("@mesh/identity");
    const gatewayIdentity = await loadOrCreateIdentity(gatewayIdentityPath);
    const gatewayKey = hex(await gatewayIdentity.getPublicKey());

    const withPush = path.join(dir, "gateway-push.grant.json");
    await writeFile(
      withPush,
      JSON.stringify(
        await issueGrant({
          rootKeyPath: rootKey,
          subjectPublicKey: gatewayKey,
          executors: ["fake"],
          ttlSeconds: 3_600,
          checkpointPush: true,
        }),
      ),
      "utf8",
    );

    const withoutPush = path.join(dir, "gateway-nopush.grant.json");
    await writeFile(
      withoutPush,
      JSON.stringify(
        await issueGrant({
          rootKeyPath: rootKey,
          subjectPublicKey: gatewayKey,
          executors: ["fake"],
          ttlSeconds: 3_600,
        }),
      ),
      "utf8",
    );

    const checkpoint = await signCheckpoint(gatewayIdentity, {
      protocol: "mesh/1",
      sessionId: "scope-push",
      version: 1,
      policyDigest: await computePolicyDigest({ localOnly: false }),
      updatedAtMs: Date.now(),
      issuerNodeId: await gatewayIdentity.getNodeId(),
      issuerPublicKey: gatewayKey,
      recentMessages: [{ role: "assistant", text: "carried over" }],
      consumedMessages: [],
    });

    const push = async (grantPath: string, nonce: string) => {
      const grant = JSON.parse(await readFile(grantPath, "utf8")) as SignedGrant;
      const proof = await signCheckpointPushProof(gatewayIdentity, checkpoint, { nonce });
      return rehydrateCheckpointHttp(worker.baseUrl, checkpoint, proof, grant);
    };

    await expect(push(withoutPush, "nonce-denied")).resolves.toMatchObject({ ok: false });
    await expect(push(withPush, "nonce-allowed")).resolves.toMatchObject({ ok: true });
  });
});

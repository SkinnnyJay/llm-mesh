/**
 * Who handed this node a checkpoint (ADR 0017). `verifyCheckpoint` answers who
 * wrote one; a signed document can be copied, and on a session this node has
 * never seen nothing else stands between a copy and being adopted whole.
 */
import { MeshErrorCode } from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import {
  canonicalGrantBytes,
  computePolicyDigest,
  type SessionCheckpoint,
  type SignableGrant,
  type SignedGrant,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  signCheckpoint,
  signCheckpointPushProof,
  type Executor,
  type ReplayMemory,
} from "../src/index.js";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const ISSUER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 51);
const PUSHER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);
const ROOT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 151);
const NOW = 1_000_000;

const noopExecutor: Executor = {
  async *execute() {
    throw new Error("not used");
  },
};

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function checkpointFrom(
  issuer: IdentityProvider,
  sessionId = "session_push",
  version = 1,
): Promise<SessionCheckpoint> {
  return signCheckpoint(issuer, {
    protocol: "mesh/1",
    sessionId,
    version,
    policyDigest: await computePolicyDigest({ localOnly: false }),
    updatedAtMs: NOW,
    issuerNodeId: await issuer.getNodeId(),
    issuerPublicKey: hex(await issuer.getPublicKey()),
    recentMessages: [{ role: "assistant", text: "hi" }],
    consumedMessages: [],
  });
}

async function nodeWith(
  options: { requireProof?: boolean; denied?: string[]; replayMemory?: ReplayMemory } = {},
) {
  return createInProcessNode({
    identity: await createIdentityFromSeed(NODE_SEED),
    executor: noopExecutor,
    replayMemory: options.replayMemory ?? createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: () => NOW,
    ...(options.requireProof === true ? { requireCheckpointProof: true } : {}),
    ...(options.denied === undefined ? {} : { deniedSenders: options.denied }),
  });
}

describe("checkpoint push proof", () => {
  it("accepts a bare checkpoint when no proof is required", async () => {
    // A fleet upgrades a node at a time; the old shape has to keep working.
    const node = await nodeWith();
    const checkpoint = await checkpointFrom(await createIdentityFromSeed(ISSUER_SEED));

    await expect(node.rehydrateCheckpoint(checkpoint)).resolves.toMatchObject({ ok: true });
  });

  it("refuses a bare checkpoint once a proof is required", async () => {
    const node = await nodeWith({ requireProof: true });
    const checkpoint = await checkpointFrom(await createIdentityFromSeed(ISSUER_SEED));

    const result = await node.rehydrateCheckpoint(checkpoint);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("accepts a proof from a pusher who is not the issuer", async () => {
    // A gateway hands on a checkpoint a third node wrote. Requiring the two
    // keys to match would break failover, which is the whole demo.
    const node = await nodeWith({ requireProof: true });
    const checkpoint = await checkpointFrom(await createIdentityFromSeed(ISSUER_SEED));
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const proof = await signCheckpointPushProof(pusher, checkpoint, {
      nonce: "nonce_1",
      now: NOW,
    });

    await expect(node.rehydrateCheckpoint(checkpoint, proof)).resolves.toMatchObject({
      ok: true,
    });
  });

  it("refuses a replayed proof, so a captured push works exactly once", async () => {
    // The attack this exists to stop: capture one legitimate push, replay it
    // across the fleet to plant a transcript and pre-consume message ids.
    const node = await nodeWith({ requireProof: true });
    const checkpoint = await checkpointFrom(await createIdentityFromSeed(ISSUER_SEED));
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const proof = await signCheckpointPushProof(pusher, checkpoint, {
      nonce: "nonce_replay",
      now: NOW,
    });

    await expect(node.rehydrateCheckpoint(checkpoint, proof)).resolves.toMatchObject({
      ok: true,
    });
    const second = await node.rehydrateCheckpoint(checkpoint, proof);

    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error.code).toBe(MeshErrorCode.Replay);
  });

  it("lets one proof through once when copies arrive together", async () => {
    // Both copies pass the early replay check before either is recorded, so
    // recording has to be the step that decides.
    // A store whose answer takes a moment to come back, as one on disk can,
    // so every copy has looked before any has been recorded.
    const memory = createMemoryReplayMemory();
    const slowLookup: ReplayMemory = {
      async has(...args) {
        const seen = await memory.has(...args);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return seen;
      },
      remember: (...args) => memory.remember(...args),
    };
    const node = await nodeWith({ requireProof: true, replayMemory: slowLookup });
    const checkpoint = await checkpointFrom(await createIdentityFromSeed(ISSUER_SEED));
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const proof = await signCheckpointPushProof(pusher, checkpoint, {
      nonce: "nonce_race",
      now: NOW,
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, () => node.rehydrateCheckpoint(checkpoint, proof)),
    );

    const replays = results.filter(
      (result) => !result.ok && result.error.code === MeshErrorCode.Replay,
    );
    expect(replays).toHaveLength(9);
  });

  it("refuses a proof pointed at a different checkpoint", async () => {
    const node = await nodeWith({ requireProof: true });
    const issuer = await createIdentityFromSeed(ISSUER_SEED);
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    // Two checkpoints for the same session, both properly signed — so the
    // only thing that can separate them is the digest the proof carries.
    const covered = await checkpointFrom(issuer, "session_covered", 1);
    const other = await checkpointFrom(issuer, "session_covered", 2);
    const proof = await signCheckpointPushProof(pusher, covered, {
      nonce: "nonce_2",
      now: NOW,
    });

    const result = await node.rehydrateCheckpoint(other, proof);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("refuses a proof whose signature does not verify", async () => {
    const node = await nodeWith({ requireProof: true });
    const checkpoint = await checkpointFrom(await createIdentityFromSeed(ISSUER_SEED));
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const proof = await signCheckpointPushProof(pusher, checkpoint, {
      nonce: "nonce_3",
      now: NOW,
    });

    const forged = { ...proof, nonce: "nonce_other" };
    const result = await node.rehydrateCheckpoint(checkpoint, forged);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("refuses an expired proof", async () => {
    const node = await nodeWith({ requireProof: true });
    const checkpoint = await checkpointFrom(await createIdentityFromSeed(ISSUER_SEED));
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const proof = await signCheckpointPushProof(pusher, checkpoint, {
      nonce: "nonce_4",
      now: NOW - 3_600_000,
    });

    const result = await node.rehydrateCheckpoint(checkpoint, proof);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.Expired);
  });

  it("checks a proof that is present even when none is required", async () => {
    // Presenting a bad proof is worse than presenting none.
    const node = await nodeWith();
    const checkpoint = await checkpointFrom(await createIdentityFromSeed(ISSUER_SEED));
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const proof = await signCheckpointPushProof(pusher, checkpoint, {
      nonce: "nonce_5",
      now: NOW - 3_600_000,
    });

    await expect(node.rehydrateCheckpoint(checkpoint, proof)).resolves.toMatchObject({
      ok: false,
    });
  });

  it("lets a local deny reach the deliverer, not just the author", async () => {
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const node = await nodeWith({
      requireProof: true,
      denied: [await pusher.getNodeId()],
    });
    const checkpoint = await checkpointFrom(await createIdentityFromSeed(ISSUER_SEED));
    const proof = await signCheckpointPushProof(pusher, checkpoint, {
      nonce: "nonce_6",
      now: NOW,
    });

    const result = await node.rehydrateCheckpoint(checkpoint, proof);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });
});

describe("checkpointPush scope", () => {
  async function grantFor(
    subject: IdentityProvider,
    options: { checkpointPush: boolean; root?: IdentityProvider },
  ): Promise<SignedGrant> {
    const root = options.root ?? (await createIdentityFromSeed(ROOT_SEED));
    const signable: SignableGrant = {
      protocol: "mesh/1",
      type: "grant",
      subjectPublicKey: hex(await subject.getPublicKey()),
      scopes: { executors: ["fake"], checkpointPush: options.checkpointPush },
      issuerPublicKey: hex(await root.getPublicKey()),
      issuedAtMs: NOW - 1_000,
      expiresAtMs: NOW + 600_000,
    };
    return { ...signable, signature: hex(await root.sign(canonicalGrantBytes(signable))) };
  }

  async function nodeTrusting(): Promise<ReturnType<typeof createInProcessNode>> {
    const root = await createIdentityFromSeed(ROOT_SEED);
    return createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: noopExecutor,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => NOW,
      trustedGrantRoots: [hex(await root.getPublicKey())],
      executorKind: "fake",
      // Grants gate this route only where the operator has also demanded a
      // proof: enabling grants is a decision about execution.
      requireCheckpointProof: true,
    });
  }

  async function pushWith(
    node: ReturnType<typeof createInProcessNode>,
    grant: SignedGrant | undefined,
    nonce: string,
  ) {
    const issuer = await createIdentityFromSeed(ISSUER_SEED);
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const checkpoint = await checkpointFrom(issuer, `session_${nonce}`);
    const proof = await signCheckpointPushProof(pusher, checkpoint, { nonce, now: NOW });
    return node.rehydrateCheckpoint(checkpoint, proof, grant);
  }

  it("admits a push from a principal the root granted it to", async () => {
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const node = await nodeTrusting();

    const result = await pushWith(node, await grantFor(pusher, { checkpointPush: true }), "n1");

    expect(result).toMatchObject({ ok: true });
  });

  it("refuses a push from a principal whose grant withholds it", async () => {
    // The scope is the point: a principal allowed to run work is not thereby
    // allowed to install session state.
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const node = await nodeTrusting();

    const result = await pushWith(node, await grantFor(pusher, { checkpointPush: false }), "n2");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("refuses a push carrying no grant once roots are configured", async () => {
    const node = await nodeTrusting();

    const result = await pushWith(node, undefined, "n3");

    expect(result.ok).toBe(false);
  });

  it("refuses a grant issued to somebody other than the pusher", async () => {
    // What proof of possession buys: the grant names a key, and the proof shows
    // the pusher holds it, so a grant lifted from another node is inert.
    const other = await createIdentityFromSeed(NODE_SEED);
    const node = await nodeTrusting();

    const result = await pushWith(node, await grantFor(other, { checkpointPush: true }), "n4");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("refuses a grant from a root this node does not trust", async () => {
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const stranger = await createIdentityFromSeed(NODE_SEED);
    const node = await nodeTrusting();

    const result = await pushWith(
      node,
      await grantFor(pusher, { checkpointPush: true, root: stranger }),
      "n5",
    );

    expect(result.ok).toBe(false);
  });

  it("ignores grants on this route when no roots are configured", async () => {
    // Off by default, like every other authorization control here.
    const node = await nodeWith();
    const issuer = await createIdentityFromSeed(ISSUER_SEED);
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const checkpoint = await checkpointFrom(issuer, "session_ungated");
    const proof = await signCheckpointPushProof(pusher, checkpoint, { nonce: "n6", now: NOW });

    await expect(node.rehydrateCheckpoint(checkpoint, proof)).resolves.toMatchObject({
      ok: true,
    });
  });
});

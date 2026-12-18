import { defined } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import {
  buildSignableCheckpoint,
  canonicalBytes,
  computePolicyDigest,
  type SessionCheckpoint,
} from "@mesh/protocol";
import { describe, expect, it } from "vitest";
import { cachePeerCheckpoint, type ForwardContext, handOverCheckpoint } from "../src/forwarding.js";
import { verifyCheckpoint } from "../src/index.js";

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function signedCheckpoint(sessionId: string, text: string): Promise<SessionCheckpoint> {
  const identity = await createIdentityFromSeed(new Uint8Array(32).fill(7));
  const body = {
    protocol: "mesh/1" as const,
    sessionId,
    version: 1,
    policyDigest: await computePolicyDigest({ localOnly: false }),
    updatedAtMs: 1_000,
    issuerNodeId: await identity.getNodeId(),
    issuerPublicKey: bytesToHex(await identity.getPublicKey()),
    recentMessages: [{ role: "assistant" as const, text }],
    consumedMessages: [],
  };
  const signature = bytesToHex(
    await identity.sign(canonicalBytes(buildSignableCheckpoint({ ...body, signature: "" }))),
  );
  return { ...body, signature };
}

const turnDigest = await computePolicyDigest({ localOnly: false });
const pusherIdentity = await createIdentityFromSeed(new Uint8Array(32).fill(9));

function contextFor(
  sessionId: string,
  fetched: SessionCheckpoint,
  trustProfile: "owned" | "public" = "owned",
): ForwardContext {
  return {
    sessionId,
    policyDigest: turnDigest,
    session: { checkpoint: null, consumed: [], ownedHandOverOnly: false },
    peers: [{ baseUrl: "http://peer.test", trustProfile }],
    node: { fetchPeerCheckpoint: async () => fetched, identity: pusherIdentity },
  } as unknown as ForwardContext;
}

const peer = (trustProfile: "owned" | "public") => ({
  baseUrl: "http://next.test",
  trustProfile,
});

describe("cachePeerCheckpoint", () => {
  it("caches a checkpoint that answers the session it was asked for", async () => {
    const checkpoint = await signedCheckpoint("session_wanted", "real reply");
    await expect(verifyCheckpoint(checkpoint)).resolves.toBe(true);
    const context = contextFor("session_wanted", checkpoint);

    await cachePeerCheckpoint(defined(context.peers[0]), context);

    expect(context.session.checkpoint).toEqual(checkpoint);
  });

  it("drops a checkpoint that names a different session", async () => {
    const checkpoint = await signedCheckpoint("session_other", "forged turn");
    await expect(verifyCheckpoint(checkpoint)).resolves.toBe(true);
    const context = contextFor("session_wanted", checkpoint);

    await cachePeerCheckpoint(defined(context.peers[0]), context);

    expect(context.session.checkpoint).toBeNull();
  });
});

describe("public-origin checkpoints", () => {
  it("marks a checkpoint cached from a public peer", async () => {
    const checkpoint = await signedCheckpoint("session_wanted", "peer reply");
    const context = contextFor("session_wanted", checkpoint, "public");

    await cachePeerCheckpoint(defined(context.peers[0]), context);

    expect(context.session.publicOriginCheckpoint).toBe(true);
  });

  it("does not mark one cached from an owned peer", async () => {
    const checkpoint = await signedCheckpoint("session_wanted", "peer reply");
    const context = contextFor("session_wanted", checkpoint, "owned");

    await cachePeerCheckpoint(defined(context.peers[0]), context);

    expect(context.session.publicOriginCheckpoint).toBe(false);
  });

  it("refuses to hand a public-authored transcript to an owned peer", async () => {
    const checkpoint = await signedCheckpoint("session_wanted", "forged turn");
    const context = contextFor("session_wanted", checkpoint, "public");
    await cachePeerCheckpoint(defined(context.peers[0]), context);

    const pushed: SessionCheckpoint[] = [];
    context.node.pushPeerCheckpoint = async (_url: string, cp: SessionCheckpoint) => {
      pushed.push(cp);
      return { ok: true as const, value: undefined };
    };

    await handOverCheckpoint(peer("owned") as never, context);

    expect(pushed).toEqual([]);
  });

  it("still hands it to another public peer, so continuity there survives", async () => {
    const checkpoint = await signedCheckpoint("session_wanted", "peer reply");
    const context = contextFor("session_wanted", checkpoint, "public");
    await cachePeerCheckpoint(defined(context.peers[0]), context);

    const pushed: SessionCheckpoint[] = [];
    context.node.pushPeerCheckpoint = async (_url: string, cp: SessionCheckpoint) => {
      pushed.push(cp);
      return { ok: true as const, value: undefined };
    };

    await handOverCheckpoint(peer("public") as never, context);

    expect(pushed).toHaveLength(1);
  });
});

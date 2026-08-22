import { createIdentityFromSeed } from "@mesh/identity";
import {
  buildSignableCheckpoint,
  canonicalBytes,
  computePolicyDigest,
  type SessionCheckpoint,
} from "@mesh/protocol";
import { describe, expect, it } from "vitest";
import {
  cachePeerCheckpoint,
  handOverCheckpoint,
  type ForwardContext,
} from "../src/forwarding.js";
import { verifyCheckpoint } from "../src/index.js";

/**
 * A checkpoint names the session it belongs to, and that name is what the
 * receiving side files it under. Nothing checked it against the session that
 * was actually requested.
 *
 * `verifyCheckpoint` cannot catch this: it derives the issuer from the key
 * embedded in the checkpoint, so a peer signing its own reply always passes.
 * The signature proves who wrote it, never that it answers the question asked.
 */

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
    await identity.sign(
      canonicalBytes(buildSignableCheckpoint({ ...body, signature: "" })),
    ),
  );
  return { ...body, signature };
}

/** The node doing the handing over; it signs the push proof (ADR 0015). */
const pusherIdentity = await createIdentityFromSeed(new Uint8Array(32).fill(9));

function contextFor(
  sessionId: string,
  fetched: SessionCheckpoint,
  trustProfile: "owned" | "public" = "owned",
): ForwardContext {
  return {
    sessionId,
    session: { checkpoint: null, consumed: [], ownedHandOverOnly: false },
    peers: [{ baseUrl: "http://peer.test", trustProfile }],
    // handOverCheckpoint signs a push proof with this node's key (ADR 0015),
    // so a context without an identity is not one production can produce.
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

    await cachePeerCheckpoint(context.peers[0]!, context);

    expect(context.session.checkpoint).toEqual(checkpoint);
  });

  it("drops a checkpoint that names a different session", async () => {
    // A hostile worker asked for session A answers with a self-signed
    // checkpoint naming session B, whose transcript it wrote. Cached here it is
    // handed on at failover and written under B by the receiver, which keys off
    // the checkpoint's own sessionId — putting attacker-authored turns into an
    // unrelated session's history.
    //
    // An honest-but-buggy peer gets this wrong too: returning the wrong session
    // silently makes failover continue the wrong transcript.
    const checkpoint = await signedCheckpoint("session_other", "forged turn");
    await expect(verifyCheckpoint(checkpoint)).resolves.toBe(true);
    const context = contextFor("session_wanted", checkpoint);

    await cachePeerCheckpoint(context.peers[0]!, context);

    expect(context.session.checkpoint).toBeNull();
  });
});

/**
 * A checkpoint's issuer is whoever signed it, and `verifyCheckpoint` derives
 * that from the checkpoint's own embedded key — so a peer signing its own reply
 * always passes. Trust profiles already stop a private transcript reaching a
 * public peer; nothing stopped the reverse, where a transcript a *public* peer
 * authored is installed on an owned one and becomes the model's history.
 */
describe("public-origin checkpoints", () => {
  it("marks a checkpoint cached from a public peer", async () => {
    const checkpoint = await signedCheckpoint("session_wanted", "peer reply");
    const context = contextFor("session_wanted", checkpoint, "public");

    await cachePeerCheckpoint(context.peers[0]!, context);

    expect(context.session.publicOriginCheckpoint).toBe(true);
  });

  it("does not mark one cached from an owned peer", async () => {
    const checkpoint = await signedCheckpoint("session_wanted", "peer reply");
    const context = contextFor("session_wanted", checkpoint, "owned");

    await cachePeerCheckpoint(context.peers[0]!, context);

    expect(context.session.publicOriginCheckpoint).toBe(false);
  });

  it("refuses to hand a public-authored transcript to an owned peer", async () => {
    // The mirror of the rule that already stops a private transcript reaching a
    // public peer. Without it, a hostile public worker writes the history that
    // the user's own hardware continues from.
    const checkpoint = await signedCheckpoint("session_wanted", "forged turn");
    const context = contextFor("session_wanted", checkpoint, "public");
    await cachePeerCheckpoint(context.peers[0]!, context);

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
    await cachePeerCheckpoint(context.peers[0]!, context);

    const pushed: SessionCheckpoint[] = [];
    context.node.pushPeerCheckpoint = async (_url: string, cp: SessionCheckpoint) => {
      pushed.push(cp);
      return { ok: true as const, value: undefined };
    };

    await handOverCheckpoint(peer("public") as never, context);

    expect(pushed).toHaveLength(1);
  });
});

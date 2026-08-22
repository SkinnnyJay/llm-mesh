import { createIdentityFromSeed } from "@mesh/identity";
import {
  buildSignableCheckpoint,
  canonicalBytes,
  computePolicyDigest,
  type SessionCheckpoint,
} from "@mesh/protocol";
import { describe, expect, it } from "vitest";
import { cachePeerCheckpoint, type ForwardContext } from "../src/forwarding.js";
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

function contextFor(sessionId: string, fetched: SessionCheckpoint): ForwardContext {
  return {
    sessionId,
    session: { checkpoint: null },
    node: { fetchPeerCheckpoint: async () => fetched },
  } as unknown as ForwardContext;
}

describe("cachePeerCheckpoint", () => {
  it("caches a checkpoint that answers the session it was asked for", async () => {
    const checkpoint = await signedCheckpoint("session_wanted", "real reply");
    await expect(verifyCheckpoint(checkpoint)).resolves.toBe(true);
    const context = contextFor("session_wanted", checkpoint);

    await cachePeerCheckpoint("http://peer.test", context);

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

    await cachePeerCheckpoint("http://peer.test", context);

    expect(context.session.checkpoint).toBeNull();
  });
});

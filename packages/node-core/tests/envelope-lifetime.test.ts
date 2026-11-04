/**
 * An envelope's lifetime is bounded (ADR 0024).
 *
 * Replay memory has to remember a message id until its envelope expires.
 * Without a cap, an envelope valid until 2099 holds a row until 2099, and a
 * bounded in-memory store can be flushed by fresh envelopes and then replayed.
 * A future-dated envelope is refused for the same reason a future-dated grant
 * is: it lets a sender pre-sign traffic for later.
 */
import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  ENVELOPE_CLOCK_SKEW_MS,
  MAX_ENVELOPE_LIFETIME_MS,
  type Envelope,
  type SignableEnvelope,
} from "@mesh/protocol";
import { describe, expect, it } from "vitest";
import { admitEnvelope, createMemoryReplayMemory } from "../src/index.js";

const NOW = 1_000_000_000;
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

async function envelope(issuedAtMs: number, expiresAtMs: number): Promise<Envelope> {
  const sender = await createIdentityFromSeed(
    Uint8Array.from({ length: 32 }, (_, index) => index + 1),
  );
  const policy = { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: "msg_lifetime",
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs,
    expiresAtMs,
    nonce: "nonce_lifetime",
    sessionId: asSessionId("session_lifetime"),
    requestId: asRequestId("request_lifetime"),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: "PING", policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

async function admit(candidate: Envelope) {
  return admitEnvelope(candidate, {
    identity: await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    ),
    replayMemory: createMemoryReplayMemory(),
    clock: () => NOW,
  });
}

describe("envelope lifetime", () => {
  it("admits an envelope that lives exactly the maximum", async () => {
    const result = await admit(await envelope(NOW, NOW + MAX_ENVELOPE_LIFETIME_MS));

    expect(result.ok).toBe(true);
  });

  it("refuses an envelope that lives longer than the maximum", async () => {
    const result = await admit(await envelope(NOW, NOW + MAX_ENVELOPE_LIFETIME_MS + 1));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
      expect(result.error.message).toBe("envelope lifetime exceeds the maximum");
    }
  });

  it("admits an envelope issued within the clock skew allowance", async () => {
    const issued = NOW + ENVELOPE_CLOCK_SKEW_MS;

    const result = await admit(await envelope(issued, issued + 60_000));

    expect(result.ok).toBe(true);
  });

  it("refuses an envelope issued further in the future than the skew allows", async () => {
    const issued = NOW + ENVELOPE_CLOCK_SKEW_MS + 1;

    const result = await admit(await envelope(issued, issued + 60_000));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
      expect(result.error.message).toBe("envelope is not yet valid");
    }
  });

  it("refuses an envelope that expires before it is issued", async () => {
    // Inside the skew allowance, so only this check stands in the way.
    const result = await admit(await envelope(NOW + 50_000, NOW + 10_000));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
      expect(result.error.message).toBe("envelope expires before it is issued");
    }
  });
});

import { MeshErrorCode } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import { canonicalBytes } from "@mesh/protocol";
import { describe, expect, it } from "vitest";
import {
  decodeAndVerifyNodeAnnouncement,
  encodeNodeAnnouncement,
  signNodeAnnouncement,
} from "../src/announcement.js";

function seed(byte: number): Uint8Array {
  return new Uint8Array(32).fill(byte);
}

const NOW = 1_800_000_000_000;

function fields(overrides: Record<string, unknown> = {}) {
  return {
    protocol: "mesh/1" as const,
    baseUrl: "http://10.0.0.7:8787",
    trustProfile: "owned" as const,
    issuedAtMs: NOW,
    expiresAtMs: NOW + 600_000,
    ...overrides,
  };
}

describe("signed announcements", () => {
  it("round-trips through encode, decode, and signature verification", async () => {
    const identity = await createIdentityFromSeed(seed(1));
    const announcement = await signNodeAnnouncement(fields(), identity);

    const result = await decodeAndVerifyNodeAnnouncement(
      encodeNodeAnnouncement(announcement),
      { nowMs: NOW },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      baseUrl: "http://10.0.0.7:8787",
      nodeId: await identity.getNodeId(),
      trustProfile: "owned",
      verified: true,
    });
  });

  it("binds the announced nodeId to the key that signed it", async () => {
    const identity = await createIdentityFromSeed(seed(2));
    const announcement = await signNodeAnnouncement(fields(), identity);

    expect(announcement.nodeId).toBe(await identity.getNodeId());
    expect(announcement.publicKey).toBe(
      Buffer.from(await identity.getPublicKey()).toString("hex"),
    );
  });

  it("carries trustProfile as the announcer's own claim, not a verdict", async () => {
    const identity = await createIdentityFromSeed(seed(3));
    const announcement = await signNodeAnnouncement(
      fields({ trustProfile: "public" }),
      identity,
    );

    const result = await decodeAndVerifyNodeAnnouncement(
      encodeNodeAnnouncement(announcement),
      { nowMs: NOW },
    );

    expect(result.ok && result.value.trustProfile).toBe("public");
  });

  // A relay is a dumb pipe anyone can write to, so the wire has to be the thing
  // that catches an altered address — not the relay's good behaviour.
  it("rejects an announcement whose baseUrl was rewritten in flight", async () => {
    const identity = await createIdentityFromSeed(seed(4));
    const announcement = await signNodeAnnouncement(fields(), identity);
    const tampered = { ...announcement, baseUrl: "http://attacker.example:8787" };

    const result = await decodeAndVerifyNodeAnnouncement(
      encodeNodeAnnouncement(tampered),
      { nowMs: NOW },
    );

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe(MeshErrorCode.InvalidSignature);
  });

  // The whole point of the binding: an attacker cannot advertise a fresh
  // address under a node id the reader already trusts.
  it("rejects an announcement claiming another node's id", async () => {
    const victim = await createIdentityFromSeed(seed(5));
    const attacker = await createIdentityFromSeed(seed(6));

    const signable = {
      ...fields({ baseUrl: "http://attacker.example:8787" }),
      nodeId: await victim.getNodeId(),
      publicKey: Buffer.from(await attacker.getPublicKey()).toString("hex"),
    };
    const forged = {
      ...signable,
      signature: Buffer.from(await attacker.sign(canonicalBytes(signable))).toString("hex"),
    };

    const result = await decodeAndVerifyNodeAnnouncement(
      encodeNodeAnnouncement(forged),
      { nowMs: NOW },
    );

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toContain("nodeId does not match publicKey");
  });

  it("rejects an announcement past its expiry", async () => {
    const identity = await createIdentityFromSeed(seed(7));
    const announcement = await signNodeAnnouncement(fields(), identity);

    const result = await decodeAndVerifyNodeAnnouncement(
      encodeNodeAnnouncement(announcement),
      { nowMs: NOW + 600_001 },
    );

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe(MeshErrorCode.Expired);
  });
});

describe("unsigned announcements", () => {
  it("are dropped by default", async () => {
    const content = encodeNodeAnnouncement({ ...fields(), nodeId: "node_unsigned" });

    const result = await decodeAndVerifyNodeAnnouncement(content, { nowMs: NOW });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe(MeshErrorCode.InvalidSignature);
  });

  it("are readable but marked unverified when the caller opts in", async () => {
    const content = encodeNodeAnnouncement({ ...fields(), nodeId: "node_unsigned" });

    const result = await decodeAndVerifyNodeAnnouncement(content, {
      nowMs: NOW,
      requireSigned: false,
    });

    expect(result.ok && result.value).toEqual({
      baseUrl: "http://10.0.0.7:8787",
      nodeId: "node_unsigned",
      trustProfile: "owned",
      verified: false,
    });
  });
});

describe("malformed relay content", () => {
  it("rejects content that is not json", async () => {
    const result = await decodeAndVerifyNodeAnnouncement("not json at all");

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe(MeshErrorCode.SchemaInvalid);
  });

  it("rejects an announcement for a different protocol version", async () => {
    const result = await decodeAndVerifyNodeAnnouncement(
      JSON.stringify({ ...fields({ protocol: "mesh/2" }), nodeId: "node_x" }),
      { nowMs: NOW, requireSigned: false },
    );

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe(MeshErrorCode.SchemaInvalid);
  });

  it("rejects unknown extra fields rather than ignoring them", async () => {
    const result = await decodeAndVerifyNodeAnnouncement(
      JSON.stringify({ ...fields(), nodeId: "node_x", surprise: "payload" }),
      { nowMs: NOW, requireSigned: false },
    );

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe(MeshErrorCode.SchemaInvalid);
  });

  it("rejects an announcement that expires before it was issued", async () => {
    const result = await decodeAndVerifyNodeAnnouncement(
      JSON.stringify({
        ...fields({ expiresAtMs: NOW - 1 }),
        nodeId: "node_x",
      }),
      { nowMs: NOW - 1000, requireSigned: false },
    );

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe(MeshErrorCode.SchemaInvalid);
  });
});

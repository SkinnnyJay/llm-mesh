import { describe, expect, it } from "vitest";
import {
  MAX_CHECKPOINT_BYTES,
  MAX_SIGNABLE_CHECKPOINT_BYTES,
  SessionCheckpointSchema,
  SignableCheckpointSchema,
  buildSignableCheckpoint,
  canonicalCheckpointBytes,
  computeCheckpointDigest,
  type SessionCheckpoint,
} from "../src/index.js";

const checkpoint: SessionCheckpoint = {
  protocol: "mesh/1",
  sessionId: "session_1",
  version: 2,
  policyDigest: "policy_digest",
  recentMessages: [
    { role: "user", text: "hello" },
    { role: "assistant", text: "hello" },
  ],
  consumedMessages: [
    { sender: "node_client", messageId: "message_1", expiresAtMs: 2_000 },
  ],
  updatedAtMs: 1_000,
  issuerNodeId: "node_a",
  issuerPublicKey: "abcd",
  signature: "beef",
};

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

describe("SessionCheckpointSchema", () => {
  it("accepts a signed checkpoint", () => {
    expect(SessionCheckpointSchema.parse(checkpoint)).toEqual(checkpoint);
  });

  it("rejects unknown keys", () => {
    expect(() =>
      SessionCheckpointSchema.parse({ ...checkpoint, extra: true }),
    ).toThrow();
  });

  it.each([
    "sessionId",
    "version",
    "policyDigest",
    "recentMessages",
    "updatedAtMs",
    "issuerNodeId",
    "issuerPublicKey",
    "signature",
  ] as const)("rejects a checkpoint missing %s", (field) => {
    const { [field]: _removed, ...incomplete } = checkpoint;
    expect(() => SessionCheckpointSchema.parse(incomplete)).toThrow();
  });

  it("rejects a non-positive version", () => {
    expect(() =>
      SessionCheckpointSchema.parse({ ...checkpoint, version: 0 }),
    ).toThrow();
  });

  it("rejects an unknown message role", () => {
    expect(() =>
      SessionCheckpointSchema.parse({
        ...checkpoint,
        recentMessages: [{ role: "system", text: "hi" }],
      }),
    ).toThrow();
  });

  it("defaults consumedMessages to an empty list", () => {
    const { consumedMessages: _omitted, ...withoutConsumed } = checkpoint;

    expect(SessionCheckpointSchema.parse(withoutConsumed).consumedMessages).toEqual([]);
  });

  it("rejects a malformed consumed message", () => {
    expect(() =>
      SessionCheckpointSchema.parse({
        ...checkpoint,
        consumedMessages: [{ sender: "node_client", messageId: "message_1" }],
      }),
    ).toThrow();
  });

  it("rejects a signed checkpoint whose body could never have been signed", () => {
    // The window the two budgets used to disagree about: total under the wire
    // budget, body over the signable one. Accepting it meant rehydrating a
    // checkpoint this implementation could not itself have issued.
    const byteLength = (value: unknown): number =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength;
    const message = (length: number) => ({
      role: "assistant" as const,
      text: "x".repeat(length),
    });
    const full = Array.from({ length: 7 }, () => message(65_536));

    const { signature: _signature, ...base } = checkpoint;
    const padding =
      MAX_SIGNABLE_CHECKPOINT_BYTES -
      byteLength({ ...base, recentMessages: [...full, message(0)] }) +
      1;
    const withoutSignature = {
      ...base,
      recentMessages: [...full, message(padding)],
    };
    const signed = { ...withoutSignature, signature: checkpoint.signature };

    // Guard the fixture: the case is only meaningful inside the window.
    expect(byteLength(withoutSignature)).toBe(MAX_SIGNABLE_CHECKPOINT_BYTES + 1);
    expect(byteLength(signed)).toBeLessThanOrEqual(MAX_CHECKPOINT_BYTES);

    expect(SignableCheckpointSchema.safeParse(withoutSignature).success).toBe(false);
    expect(SessionCheckpointSchema.safeParse(signed).success).toBe(false);
  });

  it("rejects a checkpoint whose valid fields exceed the portable wire budget", () => {
    const oversized = {
      ...checkpoint,
      recentMessages: Array.from({ length: 9 }, () => ({
        role: "assistant" as const,
        text: "x".repeat(65_536),
      })),
    };

    expect(SessionCheckpointSchema.safeParse(oversized).success).toBe(false);
  });
});

describe("buildSignableCheckpoint", () => {
  it("strips the signature", () => {
    const { signature: _signature, ...signable } = checkpoint;
    expect(buildSignableCheckpoint(checkpoint)).toEqual(signable);
  });
});

describe("canonicalCheckpointBytes", () => {
  it("is stable under key reordering", () => {
    const signable = buildSignableCheckpoint(checkpoint);
    const reordered = {
      issuerPublicKey: signable.issuerPublicKey,
      updatedAtMs: signable.updatedAtMs,
      recentMessages: signable.recentMessages,
      consumedMessages: signable.consumedMessages,
      issuerNodeId: signable.issuerNodeId,
      policyDigest: signable.policyDigest,
      version: signable.version,
      sessionId: signable.sessionId,
      protocol: signable.protocol,
    };

    expect(decode(canonicalCheckpointBytes(reordered))).toBe(
      decode(canonicalCheckpointBytes(signable)),
    );
  });

  it("emits JCS-sorted keys", () => {
    expect(decode(canonicalCheckpointBytes(buildSignableCheckpoint(checkpoint)))).toBe(
      '{"consumedMessages":[{"expiresAtMs":2000,"messageId":"message_1","sender":"node_client"}],"issuerNodeId":"node_a","issuerPublicKey":"abcd","policyDigest":"policy_digest","protocol":"mesh/1","recentMessages":[{"role":"user","text":"hello"},{"role":"assistant","text":"hello"}],"sessionId":"session_1","updatedAtMs":1000,"version":2}',
    );
  });
});

describe("computeCheckpointDigest", () => {
  it("changes when any signed field changes", async () => {
    const signable = buildSignableCheckpoint(checkpoint);
    const digest = await computeCheckpointDigest(signable);

    await expect(computeCheckpointDigest(signable)).resolves.toBe(digest);
    await expect(
      computeCheckpointDigest({ ...signable, version: 3 }),
    ).resolves.not.toBe(digest);
  });

  it("ignores the signature", async () => {
    await expect(
      computeCheckpointDigest(
        buildSignableCheckpoint({ ...checkpoint, signature: "0bad" }),
      ),
    ).resolves.toBe(
      await computeCheckpointDigest(buildSignableCheckpoint(checkpoint)),
    );
  });
});

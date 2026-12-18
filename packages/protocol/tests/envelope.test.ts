import { describe, expect, it } from "vitest";
import {
  buildSignableEnvelope,
  computePolicyDigest,
  EnvelopeSchema,
  ExecutionEventSchema,
  SignableEnvelopeSchema,
} from "../src/index.js";

const minimalEnvelope = {
  protocol: "mesh/1",
  messageId: "msg_1",
  sender: "node_a",
  senderPublicKey: "ab".repeat(32),
  payloadType: "execute",
  issuedAtMs: 1,
  expiresAtMs: 2,
  nonce: "nonce_1",
  sessionId: "session_1",
  requestId: "request_1",
  policyDigest: "policy_digest",
  payload: { prompt: "hello" },
} as const;

const signedEnvelope = { ...minimalEnvelope, signature: "cd".repeat(64) } as const;

describe("SignableEnvelopeSchema", () => {
  it("accepts the envelope as it is signed, without a signature", () => {
    expect(SignableEnvelopeSchema.parse(minimalEnvelope)).toEqual(minimalEnvelope);
  });

  it("rejects a signature, which is not part of what is signed", () => {
    expect(() => SignableEnvelopeSchema.parse(signedEnvelope)).toThrow();
  });
});

describe("EnvelopeSchema", () => {
  it("accepts a signed envelope", () => {
    expect(EnvelopeSchema.parse(signedEnvelope)).toEqual(signedEnvelope);
  });

  it.each([
    ["a signature that is not hex", { signature: `${"cd".repeat(63)}zz` }],
    ["a short signature", { signature: "cd".repeat(8) }],
    ["an uppercase signature", { signature: "CD".repeat(64) }],
    ["a public key that is not hex", { senderPublicKey: `${"ab".repeat(31)}zz` }],
    ["a short public key", { senderPublicKey: "abcd" }],
  ])("refuses %s", (_name, override) => {
    expect(() => EnvelopeSchema.parse({ ...signedEnvelope, ...override })).toThrow();
  });

  it("refuses an envelope with no signature", () => {
    expect(() => EnvelopeSchema.parse(minimalEnvelope)).toThrow();
  });

  it("rejects unknown keys", () => {
    expect(() =>
      EnvelopeSchema.parse({
        ...signedEnvelope,
        extra: true,
      }),
    ).toThrow();
  });
});

describe("buildSignableEnvelope", () => {
  it("strips the signature from what gets signed", () => {
    expect(buildSignableEnvelope(signedEnvelope)).toEqual(minimalEnvelope);
  });
});

describe("ExecutionEventSchema", () => {
  it("accepts a token event with sequence 0", () => {
    expect(
      ExecutionEventSchema.parse({
        requestId: "request_1",
        sequence: 0,
        type: "token",
        text: "hello",
      }),
    ).toEqual({
      requestId: "request_1",
      sequence: 0,
      type: "token",
      text: "hello",
    });
  });
});

describe("computePolicyDigest", () => {
  it("is stable under key reordering", async () => {
    const a = {
      localOnly: true,
      trustProfileIds: ["owned"],
      labels: {
        tier: "private",
        owner: "me",
      },
    };
    const b = {
      labels: {
        owner: "me",
        tier: "private",
      },
      trustProfileIds: ["owned"],
      localOnly: true,
    };

    await expect(computePolicyDigest(a)).resolves.toBe(await computePolicyDigest(b));
  });
});

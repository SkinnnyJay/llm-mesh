import { describe, expect, it } from "vitest";
import {
  EnvelopeSchema,
  ExecutionEventSchema,
  buildSignableEnvelope,
  computePolicyDigest,
} from "../src/index.js";

const minimalEnvelope = {
  protocol: "mesh/1",
  messageId: "msg_1",
  sender: "node_a",
  senderPublicKey: "abcd",
  payloadType: "execute",
  issuedAtMs: 1,
  expiresAtMs: 2,
  nonce: "nonce_1",
  sessionId: "session_1",
  requestId: "request_1",
  policyDigest: "policy_digest",
  payload: { prompt: "hello" },
} as const;

describe("EnvelopeSchema", () => {
  it("accepts a minimal unsigned envelope and strips signature from signable bytes", () => {
    expect(EnvelopeSchema.parse(minimalEnvelope)).toEqual(minimalEnvelope);

    expect(
      buildSignableEnvelope({
        ...minimalEnvelope,
        signature: "signed_value",
      }),
    ).toEqual(minimalEnvelope);
  });

  it("rejects unknown keys", () => {
    expect(() =>
      EnvelopeSchema.parse({
        ...minimalEnvelope,
        extra: true,
      }),
    ).toThrow();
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

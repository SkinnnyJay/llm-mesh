import { describe, expect, it } from "vitest";
import {
  SessionCheckpointSchema,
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
      '{"issuerNodeId":"node_a","issuerPublicKey":"abcd","policyDigest":"policy_digest","protocol":"mesh/1","recentMessages":[{"role":"user","text":"hello"},{"role":"assistant","text":"hello"}],"sessionId":"session_1","updatedAtMs":1000,"version":2}',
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

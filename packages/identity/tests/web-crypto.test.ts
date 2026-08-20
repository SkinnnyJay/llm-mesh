import { asNodeId } from "@mesh/domain";
import { canonicalBytes } from "@mesh/protocol";
import { describe, expect, it } from "vitest";
import { createWebCryptoIdentity, verifyEd25519 } from "../src/index.js";

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function deriveExpectedNodeId(publicKey: Uint8Array) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKey));
  return asNodeId(`node_${bytesToHex(digest).slice(0, 32)}`);
}

describe("createWebCryptoIdentity", () => {
  it("signs and verifies canonical bytes", async () => {
    const identity = await createWebCryptoIdentity();
    const message = canonicalBytes({ b: 1, a: 2 });
    const signature = await identity.sign(message);
    const publicKey = await identity.getPublicKey();

    await expect(verifyEd25519(publicKey, message, signature)).resolves.toBe(true);
  });

  it("fails verification when the message bytes are tampered", async () => {
    const identity = await createWebCryptoIdentity();
    const message = canonicalBytes({ payload: "hello" });
    const tamperedMessage = canonicalBytes({ payload: "goodbye" });
    const signature = await identity.sign(message);
    const publicKey = await identity.getPublicKey();

    await expect(verifyEd25519(publicKey, tamperedMessage, signature)).resolves.toBe(
      false,
    );
  });

  it("derives a stable node id from the public key", async () => {
    const identity = await createWebCryptoIdentity();
    const publicKey = await identity.getPublicKey();

    await expect(identity.getNodeId()).resolves.toBe(await deriveExpectedNodeId(publicKey));
    await expect(identity.getNodeId()).resolves.toBe(await deriveExpectedNodeId(publicKey));
  });
});

describe("verifyEd25519", () => {
  it("verifies a signature without any local identity", async () => {
    const signer = await createWebCryptoIdentity();
    const message = new TextEncoder().encode("canonical bytes");
    const signature = await signer.sign(message);

    await expect(
      verifyEd25519(await signer.getPublicKey(), message, signature),
    ).resolves.toBe(true);
  });

  it.each([1, 31, 33])(
    "returns false for a %i-byte public key instead of rejecting",
    async (length) => {
      const message = new TextEncoder().encode("canonical bytes");

      await expect(
        verifyEd25519(new Uint8Array(length), message, new Uint8Array(64)),
      ).resolves.toBe(false);
    },
  );

  it("returns false for a malformed signature instead of rejecting", async () => {
    const signer = await createWebCryptoIdentity();
    const message = new TextEncoder().encode("canonical bytes");

    await expect(
      verifyEd25519(await signer.getPublicKey(), message, new Uint8Array(63)),
    ).resolves.toBe(false);
  });
});

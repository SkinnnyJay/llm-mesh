import { asNodeId } from "@mesh/domain";
import { canonicalBytes } from "@mesh/protocol";
import { describe, expect, it } from "vitest";
import { createWebCryptoIdentity } from "../src/index.js";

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

    await expect(identity.verify(publicKey, message, signature)).resolves.toBe(true);
  });

  it("fails verification when the message bytes are tampered", async () => {
    const identity = await createWebCryptoIdentity();
    const message = canonicalBytes({ payload: "hello" });
    const tamperedMessage = canonicalBytes({ payload: "goodbye" });
    const signature = await identity.sign(message);
    const publicKey = await identity.getPublicKey();

    await expect(identity.verify(publicKey, tamperedMessage, signature)).resolves.toBe(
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

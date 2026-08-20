import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { canonicalBytes } from "@mesh/protocol";
import { describe, expect, it } from "vitest";
import { createIdentityFromSeed, verifyEd25519 } from "../src/index.js";

const seed = hexToBytes("0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20");
const message = canonicalBytes({ type: "identity-parity", payload: { b: 2, a: 1 } });
const expectedPublicKey =
  "79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664";
const expectedSignature =
  "5881e00f5e242dd7709588f103f4b07f318b60ac0a6f9911cbac3580cf3e30d74a926b80aae5d4db45b9751cd0825f328ab9c88df0968a946465b3fdae8a4506";
const expectedNodeId = "node_65b60673d6ed884bf01c2c222d82ada0";

describe("WebCrypto and Noble parity", () => {
  it("matches locked public key, node id, and signature goldens from a shared seed", async () => {
    const identity = await createIdentityFromSeed(seed);
    const publicKey = await identity.getPublicKey();
    const signature = await identity.sign(message);

    expect(bytesToHex(publicKey)).toBe(expectedPublicKey);
    expect(await identity.getNodeId()).toBe(expectedNodeId);
    expect(bytesToHex(signature)).toBe(expectedSignature);
  });

  it("verifies WebCrypto signatures with Noble", async () => {
    const identity = await createIdentityFromSeed(seed);
    const publicKey = await identity.getPublicKey();
    const signature = await identity.sign(message);

    expect(ed25519.verify(signature, message, publicKey)).toBe(true);
  });

  it("verifies Noble signatures with WebCrypto", async () => {
    const identity = await createIdentityFromSeed(seed);
    const publicKey = await identity.getPublicKey();
    const signature = ed25519.sign(message, seed);

    await expect(verifyEd25519(publicKey, message, signature)).resolves.toBe(true);
  });
});

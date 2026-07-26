import { asNodeId, type NodeId } from "@mesh/domain";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { webcrypto } from "node:crypto";

export interface IdentityProvider {
  getNodeId(): Promise<NodeId>;
  getPublicKey(): Promise<Uint8Array>;
  sign(message: Uint8Array): Promise<Uint8Array>;
  verify(
    publicKey: Uint8Array,
    message: Uint8Array,
    signature: Uint8Array,
  ): Promise<boolean>;
}

type WebCryptoKey = webcrypto.CryptoKey;
type WebCryptoKeyPair = webcrypto.CryptoKeyPair;
const ED25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export async function deriveNodeIdFromPublicKey(
  publicKey: Uint8Array,
): Promise<NodeId> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKey));
  return asNodeId(`node_${bytesToHex(digest).slice(0, 32)}`);
}

function isCryptoKeyPair(
  key: WebCryptoKeyPair | WebCryptoKey,
): key is WebCryptoKeyPair {
  return "publicKey" in key && "privateKey" in key;
}

async function createIdentityProvider(
  privateKey: WebCryptoKey,
  publicKey: Uint8Array,
): Promise<IdentityProvider> {
  const nodeId = await deriveNodeIdFromPublicKey(publicKey);

  return {
    async getNodeId() {
      return nodeId;
    },
    async getPublicKey() {
      return publicKey.slice();
    },
    async sign(message) {
      return new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, message));
    },
    async verify(candidatePublicKey, message, signature) {
      const verifyKey = await crypto.subtle.importKey(
        "raw",
        candidatePublicKey,
        "Ed25519",
        true,
        ["verify"],
      );

      return crypto.subtle.verify("Ed25519", verifyKey, signature, message);
    },
  };
}

export async function createWebCryptoIdentity(): Promise<IdentityProvider> {
  const generatedKey = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!isCryptoKeyPair(generatedKey)) {
    throw new Error("expected Ed25519 key pair");
  }

  const publicKey = new Uint8Array(
    await crypto.subtle.exportKey("raw", generatedKey.publicKey),
  );

  return createIdentityProvider(generatedKey.privateKey, publicKey);
}

export async function createIdentityFromSeed(
  seed: Uint8Array,
): Promise<IdentityProvider> {
  if (seed.length !== 32) {
    throw new Error("Ed25519 seeds must be 32 bytes");
  }

  const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + seed.length);
  pkcs8.set(ED25519_PKCS8_PREFIX);
  pkcs8.set(seed, ED25519_PKCS8_PREFIX.length);

  const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, "Ed25519", true, [
    "sign",
  ]);
  const publicKey = ed25519.getPublicKey(seed);

  return createIdentityProvider(privateKey, publicKey);
}

import { asNodeId, type NodeId } from "@mesh/domain";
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

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function deriveNodeId(publicKey: Uint8Array): Promise<NodeId> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKey));
  return asNodeId(`node_${bytesToHex(digest).slice(0, 32)}`);
}

function isCryptoKeyPair(
  key: WebCryptoKeyPair | WebCryptoKey,
): key is WebCryptoKeyPair {
  return "publicKey" in key && "privateKey" in key;
}

export async function createWebCryptoIdentity(): Promise<IdentityProvider> {
  const generatedKey = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!isCryptoKeyPair(generatedKey)) {
    throw new Error("expected Ed25519 key pair");
  }

  const keyPair = generatedKey;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  const nodeId = await deriveNodeId(publicKey);

  return {
    async getNodeId() {
      return nodeId;
    },
    async getPublicKey() {
      return publicKey.slice();
    },
    async sign(message) {
      return new Uint8Array(await crypto.subtle.sign("Ed25519", keyPair.privateKey, message));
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

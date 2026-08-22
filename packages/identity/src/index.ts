import { randomBytes } from "node:crypto";
import { chmod, link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asNodeId, type NodeId } from "@mesh/domain";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { webcrypto } from "node:crypto";
import { z } from "zod";

export interface IdentityProvider {
  getNodeId(): Promise<NodeId>;
  getPublicKey(): Promise<Uint8Array>;
  sign(message: Uint8Array): Promise<Uint8Array>;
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

/**
 * Checks an Ed25519 signature. Deliberately a free function, not a method on
 * {@link IdentityProvider}: verifying a stranger's record needs no local key,
 * and requiring one made four call sites re-inline crypto.subtle and one mint a
 * throwaway keypair purely to reach a `.verify`.
 *
 * Total by contract — malformed key or signature material returns false rather
 * than rejecting, so callers on the pre-authentication path (envelope
 * admission, checkpoint verification) cannot have a promise rejection escape
 * where they expect a boolean.
 */
export async function verifyEd25519(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (publicKey.length !== 32) return false;
  try {
    const verifyKey = await crypto.subtle.importKey(
      "raw",
      publicKey,
      "Ed25519",
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("Ed25519", verifyKey, signature, message);
  } catch {
    return false;
  }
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

const IdentityFileSchema = z
  .object({
    version: z.literal(1),
    algorithm: z.literal("ed25519"),
    seedHex: z.string().regex(/^[0-9a-f]{64}$/, "seedHex must be 64 lowercase hex chars"),
  })
  .strict();

/**
 * Reads the persistent 32-byte Ed25519 seed at `identityPath`, or creates one
 * and writes it atomically if the file does not yet exist.
 *
 * Per ADR 0002 this seed is the node's single key material: the signing
 * identity and the libp2p host key are both derived from it, so the caller
 * that needs the raw bytes (the libp2p adapter) gets them from here rather
 * than reimplementing the file format.
 */
export async function loadOrCreateIdentitySeed(
  identityPath: string,
): Promise<Uint8Array> {
  const existing = await readSeedFile(identityPath);
  if (existing !== null) return existing;

  // The caller may name a directory that does not exist yet: `mesh-node`
  // creates its data dir before calling here, but a client pointed at a fresh
  // state dir has nothing to write into.
  await mkdir(path.dirname(identityPath), { recursive: true, mode: 0o700 });

  const seed = randomBytes(32);
  const seedHex = seed.toString("hex");
  const contents = JSON.stringify({ version: 1, algorithm: "ed25519", seedHex }, null, 2);

  const tmpPath = path.join(
    path.dirname(identityPath),
    `.${path.basename(identityPath)}.${randomBytes(4).toString("hex")}.tmp`,
  );
  await writeFile(tmpPath, contents, { encoding: "utf8", mode: 0o600 });
  if (os.platform() !== "win32") {
    await chmod(tmpPath, 0o600);
  }

  try {
    // `link` refuses an existing target; `rename` would overwrite it. That
    // difference is the whole point: two processes that both miss the read
    // race to publish, and with rename the loser returns a seed that is no
    // longer on disk — it then signs with key material no verifier can look
    // up. Losing the race must mean adopting the winner's seed. The temp file
    // is a sibling, so this link can never cross a device.
    await link(tmpPath, identityPath);
    return seed;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const winner = await readSeedFile(identityPath);
    if (winner === null) throw err;
    return winner;
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/** Null when the file is absent; throws when it is present and unreadable. */
async function readSeedFile(identityPath: string): Promise<Uint8Array | null> {
  let raw: string;
  try {
    raw = await readFile(identityPath, "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  const parsed = IdentityFileSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(
      `identity file at ${identityPath} is invalid: ${parsed.error.message}`,
    );
  }

  return Buffer.from(parsed.data.seedHex, "hex");
}

/**
 * Loads a persistent Ed25519 identity from `identityPath`, or creates one and
 * writes it atomically if the file does not yet exist.
 *
 * Same path → same nodeId across process restarts.
 */
export async function loadOrCreateIdentity(
  identityPath: string,
): Promise<IdentityProvider> {
  return createIdentityFromSeed(await loadOrCreateIdentitySeed(identityPath));
}

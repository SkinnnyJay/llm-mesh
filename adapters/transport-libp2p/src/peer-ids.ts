/** Peer identity: deriving a libp2p host key from a mesh seed, and naming peers. */
import { generateKeyPairFromSeed, publicKeyFromRaw } from "@libp2p/crypto/keys";
import type { ConnectionGater, PeerId, PrivateKey } from "@libp2p/interface";
import {
  peerIdFromPrivateKey,
  peerIdFromPublicKey,
  peerIdFromString,
} from "@libp2p/peer-id";
import { multiaddr } from "@multiformats/multiaddr";

/** The libp2p host key derived from a mesh identity seed (ADR 0002). */
export async function createLibp2pPrivateKeyFromSeed(
  seed: Uint8Array,
): Promise<PrivateKey> {
  if (seed.length !== 32) {
    throw new Error("Ed25519 seeds must be 32 bytes");
  }
  return generateKeyPairFromSeed("Ed25519", seed);
}

/** The peer id a node with this seed advertises, e.g. `12D3Koo…`. */
export async function peerIdFromSeed(seed: Uint8Array): Promise<string> {
  const privateKey = await createLibp2pPrivateKeyFromSeed(seed);
  return peerIdFromPrivateKey(privateKey).toString();
}

/**
 * The peer id belonging to an Ed25519 public key.
 *
 * ADR 0002 makes both names deterministic functions of the same key, so a
 * record that carries a nodeId and a peerId can be checked for agreeing about
 * whose they are — a signer cannot honestly bind one and point the other at
 * somebody else.
 */
export function peerIdFromPublicKeyBytes(publicKey: Uint8Array): string {
  return peerIdFromPublicKey(publicKeyFromRaw(publicKey)).toString();
}

/** The peer id an allowlist entry names, whether written as an id or a multiaddr. */
export function allowedPeerId(entry: string): string {
  const trimmed = entry.trim();
  try {
    const candidate = trimmed.startsWith("/")
      ? multiaddr(trimmed)
          .getComponents()
          .find((component) => component.name === "p2p")?.value
      : trimmed;
    if (candidate !== undefined) {
      return peerIdFromString(candidate).toString();
    }
  } catch {
    // Shared error below; the entry is unusable either way.
  }
  throw new Error(
    `mesh libp2p transport: allowed peer "${entry}" is neither a peer id nor a multiaddr carrying /p2p/<peerId>`,
  );
}

/**
 * Refuses connections in both directions with peers outside `allowed`. The
 * allowlist is a local reachability decision, not an authorization boundary:
 * envelope signatures and admission remain the authority (ADR 0005).
 */
export function allowlistGater(allowed: ReadonlySet<string>): ConnectionGater {
  const deny = (peerId: PeerId): boolean => !allowed.has(peerId.toString());
  return {
    denyDialPeer: deny,
    // A dial without /p2p/ and every inbound connection only names its peer
    // once the Noise handshake is done, so the gate is checked there too.
    denyOutboundEncryptedConnection: deny,
    denyInboundEncryptedConnection: deny,
  };
}

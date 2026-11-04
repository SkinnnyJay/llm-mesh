/**
 * What libp2p peers announced they run over capability gossip (ADR 0021).
 *
 * A gateway asks this before it dials a capabilities probe, so a peer with a
 * live signed record is placed from memory and only the rest cost a round trip.
 * Records reach `remember` already verified: the subscription drops anything
 * expired, tampered, or signed by a key that does not own the peer id.
 */
import { toMultiaddr } from "./addresses.js";

/** Most peers remembered. Gossip is open to the whole mesh, so this is bounded. */
export const MAX_GOSSIPED_PEERS = 1_024;

export interface GossipedExecutorRecord {
  peerId: string;
  executors: readonly string[];
  expiresAtMs: number;
}

export interface GossipedExecutors {
  remember(record: GossipedExecutorRecord): void;
  /** The peer's announced executors, or undefined with no live record. */
  lookup(address: string): readonly string[] | undefined;
}

/**
 * The peer id a libp2p address names: the last `/p2p/` component, so a relayed
 * address resolves to its target rather than to the relay.
 */
function peerIdOf(address: string): string | undefined {
  const multiaddr = toMultiaddr(address);
  const marker = multiaddr.lastIndexOf("/p2p/");
  if (marker === -1) return multiaddr.startsWith("/") ? undefined : multiaddr;
  const peerId = multiaddr.slice(marker + "/p2p/".length).split("/")[0];
  return peerId === "" ? undefined : peerId;
}

export function createGossipedExecutors(
  clock: () => number = Date.now,
): GossipedExecutors {
  const byPeerId = new Map<string, GossipedExecutorRecord>();

  return {
    remember(record) {
      byPeerId.delete(record.peerId);
      if (byPeerId.size >= MAX_GOSSIPED_PEERS) {
        // Map iteration is insertion order, so this drops the stalest record.
        byPeerId.delete(byPeerId.keys().next().value!);
      }
      byPeerId.set(record.peerId, record);
    },
    lookup(address) {
      const peerId = peerIdOf(address);
      if (peerId === undefined) return undefined;
      const record = byPeerId.get(peerId);
      if (record === undefined) return undefined;
      if (record.expiresAtMs <= clock()) {
        byPeerId.delete(peerId);
        return undefined;
      }
      return record.executors;
    },
  };
}

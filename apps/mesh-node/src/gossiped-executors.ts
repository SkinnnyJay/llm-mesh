import { toMultiaddr } from "./addresses.js";
import { defined } from "./defined.js";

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

function peerIdOf(address: string): string | undefined {
  const multiaddr = toMultiaddr(address);
  const marker = multiaddr.lastIndexOf("/p2p/");
  if (marker === -1) return multiaddr.startsWith("/") ? undefined : multiaddr;
  const peerId = multiaddr.slice(marker + "/p2p/".length).split("/")[0];
  return peerId === "" ? undefined : peerId;
}

export function createGossipedExecutors(clock: () => number = Date.now): GossipedExecutors {
  const byPeerId = new Map<string, GossipedExecutorRecord>();

  return {
    remember(record) {
      byPeerId.delete(record.peerId);
      if (byPeerId.size >= MAX_GOSSIPED_PEERS) {
        byPeerId.delete(defined(byPeerId.keys().next().value));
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

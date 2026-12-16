import type { Libp2p } from "@libp2p/interface";
import { createNode } from "./node-factory.js";
import { allowedPeerId } from "./peer-ids.js";
import type { Libp2pPeerTransportOptions } from "./types.js";

/** The one libp2p node behind a transport, created on first use and stopped once. */
export interface LazyHost {
  /** The node if it has started. */
  current(): Libp2p | null;
  ensure(listen: string[]): Promise<Libp2p>;
  close(): Promise<void>;
}

export function createLazyHost(options: Libp2pPeerTransportOptions): LazyHost {
  const allowedPeers = new Set((options.allowedPeers ?? []).map(allowedPeerId));
  let node: Libp2p | null = null;
  let starting: Promise<Libp2p> | null = null;
  let closed = false;

  return {
    current: () => node,

    async ensure(listen) {
      if (closed) {
        throw new Error("libp2p transport: closed");
      }
      if (node !== null) return node;
      if (starting !== null) return starting;

      starting = createNode(options, listen, allowedPeers);
      try {
        node = await starting;
        return node;
      } finally {
        // Cleared on both paths: on success `node` is already assigned above,
        // and on failure this leaves the transport startable again — the relay
        // path deliberately retries after a failed create.
        starting = null;
      }
    },

    async close() {
      closed = true;
      const pending = starting;
      if (pending !== null) {
        const started = await pending.catch(() => null);
        if (started !== null) node = started;
      }
      await node?.stop();
      node = null;
    },
  };
}

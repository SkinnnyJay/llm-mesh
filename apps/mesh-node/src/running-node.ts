import type { MeshLogger } from "@mesh/logging";
import type { TransportMode } from "./options.js";

export interface RunningNode {
  /** HTTP base url, or the libp2p multiaddr when only libp2p is bound. */
  readonly baseUrl: string;
  /** Dialable libp2p multiaddr, present when libp2p is bound. */
  readonly libp2pUrl?: string;
  /**
   * Every libp2p address this node listens on. A node holding a relay
   * reservation is reachable at a relayed address that is not `libp2pUrl`.
   */
  readonly libp2pUrls?: readonly string[];
  /** Relays that accepted this node's announcement, present when --nostr is on. */
  readonly nostrRelaysAccepted?: readonly string[];
  readonly nodeId: string;
  stop(): Promise<void>;
}

export interface NodeStats {
  nodeId: string;
  startedAtMs: number;
  baseUrl: string;
  sessionCount: number;
  peerCount: number;
  transport: TransportMode;
}

/** A stop that runs once however often it is called. */
export function createStop(
  disposeAll: () => Promise<void>,
  logger: MeshLogger,
  nodeId: string,
  baseUrl: string,
): () => Promise<void> {
  let stopPromise: Promise<void> | undefined;
  return async () => {
    stopPromise ??= (async () => {
      await disposeAll();
      logger.info({
        event: "node.stopped",
        nodeId,
        baseUrl,
      });
      await logger.flush();
    })();
    await stopPromise;
  };
}

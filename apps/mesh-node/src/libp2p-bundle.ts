/**
 * On-demand access to the libp2p transport.
 *
 * Importing @mesh/transport-libp2p at module scope cost every node the better
 * part of two seconds of module loading — including http-only nodes, which are
 * the default, and `--help`, which binds nothing at all.
 */
import { toMultiaddr } from "./addresses.js";
import type { Libp2pPeerTransport } from "@mesh/transport-libp2p";

/**
 * The libp2p transport plus the two checkpoint calls that only work over it,
 * pre-bound to that transport so call sites do not have to thread it back in.
 */
export interface Libp2pBundle {
  transport: Libp2pPeerTransport;
  fetchCheckpoint: (
    address: ReturnType<typeof toMultiaddr>,
    sessionId: Parameters<
      typeof import("@mesh/transport-libp2p").fetchCheckpointLibp2p
    >[2],
    auth: Parameters<typeof import("@mesh/transport-libp2p").fetchCheckpointLibp2p>[3],
  ) => ReturnType<typeof import("@mesh/transport-libp2p").fetchCheckpointLibp2p>;
  rehydrateCheckpoint: (
    address: ReturnType<typeof toMultiaddr>,
    checkpoint: Parameters<
      typeof import("@mesh/transport-libp2p").rehydrateCheckpointLibp2p
    >[2],
    proof?: Parameters<
      typeof import("@mesh/transport-libp2p").rehydrateCheckpointLibp2p
    >[3],
  ) => ReturnType<typeof import("@mesh/transport-libp2p").rehydrateCheckpointLibp2p>;
  fetchCapabilities: (
    address: ReturnType<typeof toMultiaddr>,
  ) => ReturnType<typeof import("@mesh/transport-libp2p").fetchCapabilitiesLibp2p>;
}

/**
 * Loads the libp2p transport only when an operator asked for it. Importing it
 * eagerly cost every http-only node — the default — the better part of a second
 * of module loading it never used.
 */
export async function loadLibp2p(
  options: Parameters<typeof import("@mesh/transport-libp2p").createLibp2pPeerTransport>[0],
): Promise<Libp2pBundle> {
  const mod = await import("@mesh/transport-libp2p");
  const transport = mod.createLibp2pPeerTransport(options);
  return {
    transport,
    fetchCheckpoint: (address, sessionId, auth) =>
      mod.fetchCheckpointLibp2p(transport, address, sessionId, auth),
    rehydrateCheckpoint: (address, checkpoint, proof) =>
      mod.rehydrateCheckpointLibp2p(transport, address, checkpoint, proof),
    fetchCapabilities: (address) => mod.fetchCapabilitiesLibp2p(transport, address),
  };
}

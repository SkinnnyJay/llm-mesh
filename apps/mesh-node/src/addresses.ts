/** Address predicates shared by option validation and the start path. */
import { z } from "zod";


/** libp2p peers are multiaddrs, optionally written with a `libp2p:` scheme. */
export function isLibp2pAddress(address: string): boolean {
  return address.startsWith("/") || address.startsWith("libp2p:");
}

export function toMultiaddr(address: string): string {
  return address.startsWith("libp2p:")
    ? address.slice("libp2p:".length)
    : address;
}

export function isDialableAddress(address: string): boolean {
  return isLibp2pAddress(address)
    ? toMultiaddr(address).startsWith("/")
    : z.url().safeParse(address).success;
}


export function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}


export function isIpv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** A multiaddr that names only this machine, so announcing it reaches nobody. */
function isLoopbackMultiaddr(address: string): boolean {
  const value = toMultiaddr(address);
  return (
    value.startsWith("/ip4/127.") ||
    value.startsWith("/ip6/::1/") ||
    value.startsWith("/dns4/localhost/") ||
    value.startsWith("/dns6/localhost/")
  );
}

/**
 * Whether hosts other than this one can reach the node.
 *
 * The HTTP bind host does not answer this on its own. A circuit-relay
 * reservation is made over an *outbound* dial, so it hands a loopback-bound
 * node a publicly dialable address without changing the bind at all, and the
 * libp2p checkpoint handlers are registered to run over relayed connections.
 * An announce address is a deliberate statement that some address is dialable.
 *
 * The direct libp2p listener is not a separate case: start.ts derives it from
 * the same host.
 */
export function reachesBeyondLoopback(options: {
  host: string;
  relayPeers: readonly string[];
  announceAddresses: readonly string[];
}): boolean {
  if (!isLoopback(options.host)) return true;
  if (options.relayPeers.length > 0) return true;
  return options.announceAddresses.some((address) => !isLoopbackMultiaddr(address));
}

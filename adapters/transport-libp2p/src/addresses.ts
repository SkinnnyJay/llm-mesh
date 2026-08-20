/** Multiaddr classification and dial-address ranking. */
import type { Multiaddr } from "@multiformats/multiaddr";

function isLoopbackAddress(address: Multiaddr): boolean {
  const host = address
    .getComponents()
    .find((component) => component.name === "ip4" || component.name === "ip6")?.value;
  return host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
}

function isCircuitAddress(address: Multiaddr): boolean {
  return address.getComponents().some((component) => component.name === "p2p-circuit");
}

export function isPeerIdOnlyAddress(address: Multiaddr): boolean {
  const components = address.getComponents();
  return components.length === 1 && components[0]?.name === "p2p";
}

/**
 * Rank addresses a stranger might dial. Direct non-loopback first (a node
 * that reserved a relay still keeps its LAN/public address — see
 * `relayPeers`), then circuit, then loopback last. Loopback first is how a
 * DHT "find" looked successful and still failed across a host boundary
 * (ADR 0010); circuit-before-direct would burn the relay on every dial even
 * when a routable address exists.
 */
export function pickDialAddress(
  addresses: readonly Multiaddr[],
  peerId: string,
): Multiaddr | null {
  if (addresses.length === 0) return null;
  const withPeer = addresses.map((address) => {
    const last = address.getComponents().at(-1);
    if (last?.name === "p2p" && last.value === peerId) return address;
    // Already ends at a different peer id — do not stack another /p2p/.
    if (last?.name === "p2p") return address;
    return address.encapsulate(`/p2p/${peerId}`);
  });
  return (
    withPeer.find((address) => !isLoopbackAddress(address) && !isCircuitAddress(address)) ??
    withPeer.find(isCircuitAddress) ??
    withPeer[0] ??
    null
  );
}


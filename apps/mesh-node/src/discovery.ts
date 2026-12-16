import { createMdnsDiscovery } from "@mesh/discovery-mdns";
import { createNostrDiscovery } from "@mesh/discovery-nostr";
import type { TrustProfile } from "@mesh/protocol";
import { fetchWithTimeout } from "@mesh/transport-http";
import { isLibp2pAddress, toMultiaddr } from "./addresses.js";

const HEALTH_PROBE_TIMEOUT_MS = 300;

/**
 * Most peers one discovery source may add (ADR 0022). Announcements are free
 * to sign, so without this a relay, or anyone on the LAN, decides how large
 * the peer list grows. The first to arrive keep their slots: a later flood
 * cannot evict a peer already merged.
 */
export const MAX_DISCOVERED_PEERS_PER_SOURCE = 64;

function isLinkLocal(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return /^169\.254\./.test(bare) || /^fe[89ab][0-9a-f]:/.test(bare);
}

function isUnspecified(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "");
  return bare === "0.0.0.0" || bare === "::";
}

function isRefusedHost(host: string): boolean {
  return isLinkLocal(host) || isUnspecified(host);
}

function discoverableMultiaddr(address: string): string | undefined {
  const multiaddr = toMultiaddr(address);
  if (!multiaddr.startsWith("/")) return undefined;
  const host = /^\/(?:ip4|ip6|dns4|dns6|dns)\/([^/]+)/.exec(multiaddr)?.[1];
  if (host !== undefined && isRefusedHost(host)) return undefined;
  return address;
}

function isBareHttpOrigin(url: URL): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  return url.pathname === "/" && url.search === "" && url.hash === "";
}

/**
 * The address a discovered peer may join under, or undefined if it may not
 * join at all (ADR 0022).
 *
 * An announced address is chosen by whoever announced it, and this node will
 * later send health checks, capability probes and normal-sensitivity prompts
 * there. So an http(s) address must be a bare origin: no credentials, path,
 * query or fragment that would aim those requests somewhere other than a mesh
 * node's routes. Link-local and unspecified hosts are refused outright.
 * Loopback and private ranges are allowed, because a LAN mesh and every local
 * demo are made of them.
 */
export function discoverableAddress(address: string): string | undefined {
  if (isLibp2pAddress(address)) return discoverableMultiaddr(address);
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (!isBareHttpOrigin(url) || isRefusedHost(url.hostname)) return undefined;
  return url.origin;
}

export interface PeerAnnouncement {
  baseUrl: string;
  nodeId?: string;
}

/**
 * The signal ends the browse. Both discovery adapters stop their iterator when
 * it fires, which is what lets the merge below finish without cancelling an
 * iterator whose `next()` is still pending — a `return()` queued behind a
 * pending `next()` never runs.
 */
export type BrowsePeers = (signal: AbortSignal) => AsyncIterable<PeerAnnouncement>;

export async function healthProbe(baseUrl: string): Promise<boolean> {
  if (isLibp2pAddress(baseUrl)) return true;
  try {
    const res = await fetchWithTimeout(`${baseUrl}/health`, {}, HEALTH_PROBE_TIMEOUT_MS);
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

export function realBrowse(nodeId: string): BrowsePeers {
  return async function* browse(signal: AbortSignal) {
    const discovery = createMdnsDiscovery({ nodeId, port: 0 });
    try {
      yield* discovery.browse(signal);
    } finally {
      await discovery.close();
    }
  };
}

/**
 * Reads mesh announcements off the operator's relays. Only announcements whose
 * node id re-derives from the key that signed them get this far — the adapter
 * drops the rest — so a relay cannot invent a peer under a known node id.
 */
export function realNostrBrowse(
  relays: string[],
  nodeId: string,
  baseUrl: string,
  announcers: readonly string[] = [],
): BrowsePeers {
  return async function* browse(signal: AbortSignal) {
    const discovery = createNostrDiscovery({
      relays,
      nodeId,
      baseUrl,
      ...(announcers.length > 0 ? { announcers: [...announcers] } : {}),
    });
    try {
      yield* discovery.browse(signal);
    } finally {
      await discovery.close();
    }
  };
}

/**
 * Appends discovered peers to `peers` in place, so the node picks them up on
 * the next request. Skips this node's own advertisement (which would make it
 * forward work to itself) and any address already configured statically.
 *
 * An advertisement is a claim anyone on the LAN — or anyone with a relay
 * connection — can make, and even a verified signature only proves which key
 * said it. So discovered peers join as `public` and never receive private work.
 * Promoting one to `owned` is an explicit `--peer` decision.
 */
export async function mergeDiscoveredPeers(
  peers: Array<{ baseUrl: string; trustProfile: TrustProfile }>,
  options: {
    browse: BrowsePeers;
    timeoutMs: number;
    selfNodeId: string;
    selfBaseUrl: string;
  },
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const known = new Set(peers.map((peer) => peer.baseUrl));
  let added = 0;

  try {
    for await (const peer of options.browse(controller.signal)) {
      if (peer.nodeId === options.selfNodeId) continue;
      if (peer.baseUrl === options.selfBaseUrl) continue;
      const baseUrl = discoverableAddress(peer.baseUrl);
      if (baseUrl === undefined || known.has(baseUrl)) continue;
      known.add(baseUrl);
      peers.push({ baseUrl, trustProfile: "public" });
      added += 1;
      if (added >= MAX_DISCOVERED_PEERS_PER_SOURCE) break;
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

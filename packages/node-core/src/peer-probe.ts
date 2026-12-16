import { MS_PER_MINUTE } from "@mesh/domain";
import { defined } from "./defined.js";
import type { PeerRef } from "./placement.js";
import type { InProcessNodeOptions } from "./types.js";

const MAX_CONCURRENT_PEER_PROBES = 8;
/**
 * How long one probe may take before the peer counts as unknown. A peer that
 * accepts a connection and never answers would otherwise hold up every request
 * that names an executor.
 */
export const PEER_PROBE_TIMEOUT_MS = 1_000;
/** How long an answer is reused. A peer that restarts with new executors is re-learned after this. */
const PEER_PROBE_TTL_MINUTES = 5;
export const PEER_PROBE_TTL_MS = PEER_PROBE_TTL_MINUTES * MS_PER_MINUTE;
/** How long a failed or timed-out probe is reused, so a dead peer is not asked on every request. */
export const FAILED_PEER_PROBE_TTL_MS = 30_000;
/** Most peers remembered. Discovery lets anyone announce an address, so the cache is bounded. */
export const MAX_CACHED_PEER_PROBES = 1_024;

export type PeerExecutorLookup = (
  peers: readonly PeerRef[],
  executor: string,
) => Promise<PeerRef[]>;

interface CachedProbe {
  expiresAtMs: number;
  executors: Promise<readonly string[] | undefined>;
}

type AskPeer = NonNullable<InProcessNodeOptions["peerExecutors"]>;

/** Asks one peer, settling as unknown when it fails or takes longer than the probe timeout. */
function startProbe(baseUrl: string, ask: AskPeer, now: () => number): CachedProbe {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, PEER_PROBE_TIMEOUT_MS, undefined);
    timer.unref?.();
  });
  const entry: CachedProbe = { expiresAtMs: Number.POSITIVE_INFINITY, executors: deadline };
  entry.executors = Promise.race([Promise.resolve(baseUrl).then(ask), deadline])
    .catch(() => undefined)
    .then((executors) => {
      clearTimeout(timer);
      entry.expiresAtMs =
        now() + (executors === undefined ? FAILED_PEER_PROBE_TTL_MS : PEER_PROBE_TTL_MS);
      return executors;
    });
  return entry;
}

function createCachedProbe(ask: AskPeer, now: () => number): (peer: PeerRef) => Promise<PeerRef> {
  const cache = new Map<string, CachedProbe>();

  return async (peer) => {
    if (peer.executors !== undefined) return peer;
    let entry = cache.get(peer.baseUrl);
    if (entry === undefined || entry.expiresAtMs <= now()) {
      cache.delete(peer.baseUrl);
      if (cache.size >= MAX_CACHED_PEER_PROBES) {
        cache.delete(defined(cache.keys().next().value));
      }
      entry = startProbe(peer.baseUrl, ask, now);
      cache.set(peer.baseUrl, entry);
    }
    const executors = await entry.executors;
    return executors === undefined ? peer : { ...peer, executors };
  };
}

/** Probes a few peers at a time and stops as soon as one is known to run the executor. */
function probeUntilFound(
  peers: readonly PeerRef[],
  executor: string,
  probe: (peer: PeerRef) => Promise<PeerRef>,
): Promise<PeerRef[]> {
  return new Promise((resolve) => {
    const probed = [...peers];
    let next = 0;
    let found = false;
    const worker = async (): Promise<void> => {
      for (let i = next++; i < peers.length && !found; i = next++) {
        const answer = await probe(defined(peers[i]));
        probed[i] = answer;
        if (answer.executors?.includes(executor) === true && !found) {
          found = true;
          resolve([...probed]);
        }
      }
    };
    const settle = (): void => resolve(probed);
    void Promise.all(
      Array.from({ length: Math.min(MAX_CONCURRENT_PEER_PROBES, peers.length) }, worker),
    ).then(settle, settle);
  });
}

export function createPeerExecutorLookup(options: InProcessNodeOptions): PeerExecutorLookup {
  const ask = options.peerExecutors;
  if (ask === undefined) return async (peers) => [...peers];

  const probe = createCachedProbe(ask, () => options.clock?.() ?? Date.now());
  return (peers, executor) => probeUntilFound(peers, executor, probe);
}

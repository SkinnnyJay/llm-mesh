import { MS_PER_SECOND } from "@mesh/domain";
import { SimplePool } from "nostr-tools/pool";
import { getPublicKey } from "nostr-tools/pure";
import { type DiscoveredPeer, decodeAndVerifyNodeAnnouncement } from "./announcement.js";
import {
  type AnnouncementSource,
  acceptedRelays,
  buildAnnouncementEvent,
  deriveSecretKey,
} from "./announcement-event.js";
import { startBrowse } from "./browse.js";
import { type NostrDiscoveryOptions, NostrDiscoveryOptionsSchema } from "./options.js";
import type { NostrRelayPool } from "./relay-pool.js";

export { MESH_NOSTR_D_TAG, MESH_NOSTR_KIND } from "./event-kind.js";
export type { NostrDiscoveryOptions } from "./options.js";
export type { NostrRelayPool } from "./relay-pool.js";

export interface NostrDiscovery {
  /** Publishes an announcement and returns the relays that accepted it. */
  advertise(): Promise<string[]>;
  browse(signal?: AbortSignal): AsyncIterable<DiscoveredPeer>;
  close(): Promise<void>;
  /** The relay-facing pubkey this node publishes under. */
  readonly nostrPublicKey: Promise<string>;
}

/** Re-announces at half the lifetime so the record never lapses while the node runs. */
function scheduleRefresh(publish: () => Promise<unknown>, ttlMs: number) {
  const timer = setInterval(
    () => {
      void publish().catch(() => {
        // A relay that went away must not crash the node.
      });
    },
    Math.max(MS_PER_SECOND, Math.floor(ttlMs / 2)),
  );
  timer.unref?.();
  return timer;
}

/** The relay pool, created on first use so an unused handle opens nothing. */
function createPoolHolder(supplied: NostrRelayPool | undefined) {
  let pool: NostrRelayPool | null = null;
  return {
    get(): NostrRelayPool {
      pool ??= supplied ?? (new SimplePool() as unknown as NostrRelayPool);
      return pool;
    },
    destroy(): void {
      pool?.destroy();
      pool = null;
    },
  };
}

/**
 * Creates a Nostr-backed discovery handle for a mesh node.
 *
 * Advertising and browsing are independent, and both are supplemental: static
 * `--peer` addresses and mDNS keep working with every relay offline. Relays
 * carry claims, never authority — see ADR 0009.
 */
export function createNostrDiscovery(options: NostrDiscoveryOptions): NostrDiscovery {
  const parsed = NostrDiscoveryOptionsSchema.parse(options);
  const { relays, ttlMs, announcers } = parsed;
  const pool = createPoolHolder(parsed._pool);
  const liveBrowses = new Set<() => void>();
  const secretKey = deriveSecretKey(parsed.identity);
  const source: AnnouncementSource = {
    nodeId: parsed.nodeId,
    baseUrl: parsed.baseUrl,
    identity: parsed.identity,
    trustProfile: parsed.trustProfile,
    ttlMs,
  };
  const settings = {
    relays,
    timeoutMs: parsed.timeoutMs,
    requireSigned: parsed.requireSigned,
    allowedAnnouncers: announcers === undefined ? null : new Set(announcers),
    decodeAnnouncement: parsed._decodeAnnouncement ?? decodeAndVerifyNodeAnnouncement,
    getPool: pool.get,
    liveBrowses,
  };
  let refreshTimer: ReturnType<typeof setInterval> | null = null;

  async function publishToAnyRelay(): Promise<string[]> {
    const event = await buildAnnouncementEvent(source, secretKey, Date.now());
    return acceptedRelays(relays, pool.get().publish(relays, event));
  }

  return {
    get nostrPublicKey(): Promise<string> {
      return secretKey.then(getPublicKey);
    },

    async advertise(): Promise<string[]> {
      const accepted = await publishToAnyRelay();
      refreshTimer ??= scheduleRefresh(publishToAnyRelay, ttlMs);
      return accepted;
    },

    browse(signal?: AbortSignal): AsyncIterable<DiscoveredPeer> {
      return { [Symbol.asyncIterator]: () => startBrowse(settings, signal) };
    },

    async close(): Promise<void> {
      if (refreshTimer !== null) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
      // Terminate live browses through their own finish(), so iterators resolve
      // done: true instead of hanging on a destroyed pool.
      for (const end of [...liveBrowses]) end();
      liveBrowses.clear();
      pool.destroy();
    },
  };
}

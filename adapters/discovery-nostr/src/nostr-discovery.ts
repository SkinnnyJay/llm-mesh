import { BYTES_PER_KIB, MS_PER_MINUTE, MS_PER_SECOND } from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import { DEFAULT_TRUST_PROFILE, TrustProfileSchema } from "@mesh/protocol";
import type { EventTemplate, Event as NostrEvent } from "nostr-tools/core";
import type { Filter } from "nostr-tools/filter";
import { SimplePool } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { z } from "zod";
import {
  type DiscoveredPeer,
  decodeAndVerifyNodeAnnouncement,
  encodeNodeAnnouncement,
  type NodeAnnouncement,
  signNodeAnnouncement,
} from "./announcement.js";

const DEFAULT_ANNOUNCEMENT_TTL_MS = 10 * MS_PER_MINUTE;
const DEFAULT_RELAY_TIMEOUT_SECONDS = 5;
const DEFAULT_RELAY_TIMEOUT_MS = DEFAULT_RELAY_TIMEOUT_SECONDS * MS_PER_SECOND;

/**
 * NIP-78 application-specific data, addressable by `d` tag. Addressable (not
 * ephemeral) because a node that browses once after binding has to find peers
 * that announced before it arrived; relays keep only the newest event per
 * (pubkey, kind, `d`), so re-announcing replaces rather than accumulates.
 */
export const MESH_NOSTR_KIND = 30078;

/** Scopes the address to this protocol so mesh events do not collide with other apps. */
export const MESH_NOSTR_D_TAG = "mesh/1/node";

const NOSTR_KEY_DOMAIN = "mesh/1/nostr-discovery-key/v1";
const MAX_BUFFERED_DISCOVERED_PEERS = 256;
const MAX_SEEN_EVENT_IDS = 4_096;
const MAX_IN_FLIGHT_VERIFICATIONS = 16;
const MAX_QUEUED_VERIFICATIONS = 256;
const MAX_ANNOUNCEMENT_CONTENT_KIB = 8;
const MAX_ANNOUNCEMENT_CONTENT_CHARS = MAX_ANNOUNCEMENT_CONTENT_KIB * BYTES_PER_KIB;

const RelayUrlSchema = z
  .string()
  .refine(
    (url) => url.startsWith("ws://") || url.startsWith("wss://"),
    "relay must be a ws:// or wss:// url",
  );

const NostrDiscoveryOptionsSchema = z
  .object({
    relays: z.array(RelayUrlSchema).min(1, "at least one relay url is required"),
    nodeId: z.string().min(1).optional(),
    baseUrl: z.string().min(1),
    identity: z
      .custom<IdentityProvider>((value) => typeof value === "object" && value !== null)
      .optional(),
    trustProfile: TrustProfileSchema.default(DEFAULT_TRUST_PROFILE),
    ttlMs: z.number().int().positive().default(DEFAULT_ANNOUNCEMENT_TTL_MS),
    requireSigned: z.boolean().default(true),
    timeoutMs: z.number().int().positive().default(DEFAULT_RELAY_TIMEOUT_MS),
    announcers: z.array(z.string().min(1)).optional(),
    _pool: z
      .custom<NostrRelayPool>((value) => typeof value === "object" && value !== null)
      .optional(),
    _decodeAnnouncement: z
      .custom<typeof decodeAndVerifyNodeAnnouncement>((value) => typeof value === "function")
      .optional(),
  })
  .strict();

export type NostrDiscoveryOptions = z.input<typeof NostrDiscoveryOptionsSchema>;

function announcedNodeId(content: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const nodeId = (parsed as { nodeId?: unknown }).nodeId;
    return typeof nodeId === "string" ? nodeId : undefined;
  } catch {
    return undefined;
  }
}

/** The slice of `SimplePool` this adapter uses, so tests can supply a relay-less one. */
export interface NostrRelayPool {
  publish(relays: string[], event: NostrEvent): Promise<string>[];
  subscribe(
    relays: string[],
    filter: Filter,
    params: { onevent?: (event: NostrEvent) => void; oneose?: () => void; maxWait?: number },
  ): { close(reason?: string): void };
  destroy(): void;
}

export interface NostrDiscovery {
  /** Publishes an announcement and returns the relays that accepted it. */
  advertise(): Promise<string[]>;
  browse(signal?: AbortSignal): AsyncIterable<DiscoveredPeer>;
  close(): Promise<void>;
  /** The relay-facing pubkey this node publishes under. */
  readonly nostrPublicKey: Promise<string>;
}

/**
 * Creates a Nostr-backed discovery handle for a mesh node.
 *
 * Advertising and browsing are independent, and both are supplemental: static
 * `--peer` addresses and mDNS keep working with every relay offline. Relays
 * carry claims, never authority — see ADR 0009.
 */
export function createNostrDiscovery(options: NostrDiscoveryOptions): NostrDiscovery {
  const {
    relays,
    nodeId,
    baseUrl,
    identity,
    trustProfile,
    ttlMs,
    requireSigned,
    timeoutMs,
    announcers,
    _pool,
    _decodeAnnouncement,
  } = NostrDiscoveryOptionsSchema.parse(options);

  const allowedAnnouncers = announcers === undefined ? null : new Set(announcers);

  let pool: NostrRelayPool | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  const liveBrowses = new Set<() => void>();
  const decodeAnnouncement = _decodeAnnouncement ?? decodeAndVerifyNodeAnnouncement;

  function getPool(): NostrRelayPool {
    pool ??= _pool ?? (new SimplePool() as unknown as NostrRelayPool);
    return pool;
  }

  const secretKey = (async () => {
    if (identity === undefined) return generateSecretKey();
    const proof = await identity.sign(new TextEncoder().encode(NOSTR_KEY_DOMAIN));
    return new Uint8Array(await crypto.subtle.digest("SHA-256", proof));
  })();

  async function buildEvent(nowMs: number): Promise<NostrEvent> {
    const fields = {
      protocol: "mesh/1" as const,
      baseUrl,
      trustProfile,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    };
    let announcement: NodeAnnouncement;
    if (identity === undefined) {
      if (nodeId === undefined) {
        throw new Error("nostr discovery: nodeId is required to advertise without an identity");
      }
      announcement = { ...fields, nodeId };
    } else {
      announcement = await signNodeAnnouncement(fields, identity);
      if (nodeId !== undefined && nodeId !== announcement.nodeId) {
        throw new Error(
          "nostr discovery: nodeId does not match the identity that signs the announcement",
        );
      }
    }

    const template: EventTemplate = {
      kind: MESH_NOSTR_KIND,
      created_at: Math.floor(nowMs / MS_PER_SECOND),
      tags: [
        ["d", MESH_NOSTR_D_TAG],
        ["expiration", String(Math.floor(fields.expiresAtMs / MS_PER_SECOND))],
      ],
      content: encodeNodeAnnouncement(announcement),
    };
    return finalizeEvent(template, await secretKey);
  }

  function describePublish(result: PromiseSettledResult<string>): string | null {
    if (result.status === "rejected") {
      const reason = result.reason as Error | undefined;
      return reason?.message ?? String(result.reason);
    }
    return result.value.startsWith("connection failure:") ? result.value : null;
  }

  async function publishToAnyRelay(): Promise<string[]> {
    const event = await buildEvent(Date.now());
    const results = await Promise.allSettled(getPool().publish(relays, event));
    const failures = results.map(describePublish);
    const accepted = relays.filter((_, index) => failures[index] === null);
    if (accepted.length > 0) return accepted;
    throw new Error(
      `no nostr relay accepted the announcement (${relays.length} tried): ${failures.join("; ")}`,
    );
  }

  return {
    get nostrPublicKey(): Promise<string> {
      return secretKey.then(getPublicKey);
    },

    async advertise(): Promise<string[]> {
      const accepted = await publishToAnyRelay();
      if (refreshTimer === null) {
        refreshTimer = setInterval(
          () => {
            void publishToAnyRelay().catch(() => {
              // A relay that went away must not crash the node.
            });
          },
          Math.max(MS_PER_SECOND, Math.floor(ttlMs / 2)),
        );
        refreshTimer.unref?.();
      }
      return accepted;
    },

    browse(signal?: AbortSignal): AsyncIterable<DiscoveredPeer> {
      return {
        [Symbol.asyncIterator]() {
          const queue: DiscoveredPeer[] = [];
          const verificationQueue: string[] = [];
          const waiters: Array<(result: IteratorResult<DiscoveredPeer>) => void> = [];
          const seenEventIds = new Set<string>();
          let done = false;
          let pendingVerifications = 0;
          let subscription: { close(reason?: string): void } | null = null;
          let abortListener: (() => void) | null = null;

          function emit(peer: DiscoveredPeer): void {
            if (done) return;
            const waiter = waiters.shift();
            if (waiter !== undefined) {
              waiter({ value: peer, done: false });
            } else if (queue.length < MAX_BUFFERED_DISCOVERED_PEERS) {
              // Browsing is supplemental discovery. A stalled consumer must
              // not let an untrusted relay allocate unbounded process memory.
              queue.push(peer);
            }
          }

          function finish(): void {
            if (done) return;
            done = true;
            liveBrowses.delete(finish);
            verificationQueue.length = 0;
            if (abortListener !== null && signal !== undefined) {
              signal.removeEventListener("abort", abortListener);
              abortListener = null;
            }
            if (subscription !== null) {
              subscription.close();
              subscription = null;
            }
            for (const resolve of waiters.splice(0)) {
              resolve({ value: undefined as unknown as DiscoveredPeer, done: true });
            }
          }

          function startVerification(): void {
            while (
              !done &&
              pendingVerifications < MAX_IN_FLIGHT_VERIFICATIONS &&
              verificationQueue.length > 0
            ) {
              const content = verificationQueue.shift();
              if (content === undefined) return;
              pendingVerifications += 1;
              void decodeAnnouncement(content, { requireSigned })
                .then((result) => {
                  if (result.ok) emit(result.value);
                })
                .catch(() => {
                  // Invalid relay data must not surface as an unhandled rejection.
                })
                .finally(() => {
                  pendingVerifications -= 1;
                  startVerification();
                });
            }
          }

          const filter: Filter = {
            kinds: [MESH_NOSTR_KIND],
            "#d": [MESH_NOSTR_D_TAG],
          };

          subscription = getPool().subscribe(relays, filter, {
            maxWait: timeoutMs,
            onevent: (event) => {
              if (
                done ||
                event.content.length > MAX_ANNOUNCEMENT_CONTENT_CHARS ||
                pendingVerifications + verificationQueue.length >= MAX_QUEUED_VERIFICATIONS
              ) {
                return;
              }
              if (
                allowedAnnouncers !== null &&
                !allowedAnnouncers.has(announcedNodeId(event.content) ?? "")
              ) {
                return;
              }
              if (seenEventIds.has(event.id)) return;
              seenEventIds.add(event.id);
              if (seenEventIds.size > MAX_SEEN_EVENT_IDS) {
                const oldest = seenEventIds.values().next().value;
                if (oldest !== undefined) seenEventIds.delete(oldest);
              }
              verificationQueue.push(event.content);
              startVerification();
            },
          });
          liveBrowses.add(finish);

          if (signal?.aborted === true) {
            finish();
          } else {
            abortListener = finish;
            signal?.addEventListener("abort", abortListener, { once: true });
          }

          return {
            async next(): Promise<IteratorResult<DiscoveredPeer>> {
              const queued = queue.shift();
              if (queued !== undefined) return { value: queued, done: false };
              if (done) {
                return { value: undefined as unknown as DiscoveredPeer, done: true };
              }
              return new Promise<IteratorResult<DiscoveredPeer>>((resolve) => {
                waiters.push(resolve);
              });
            },
            async return(): Promise<IteratorResult<DiscoveredPeer>> {
              finish();
              return { value: undefined as unknown as DiscoveredPeer, done: true };
            },
          };
        },
      };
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
      if (pool !== null) {
        pool.destroy();
        pool = null;
      }
    },
  };
}

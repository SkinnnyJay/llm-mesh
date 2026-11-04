import type { IdentityProvider } from "@mesh/identity";
import type { Event as NostrEvent, EventTemplate } from "nostr-tools/core";
import type { Filter } from "nostr-tools/filter";
import { SimplePool } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { z } from "zod";
import {
  decodeAndVerifyNodeAnnouncement,
  encodeNodeAnnouncement,
  signNodeAnnouncement,
  type DiscoveredPeer,
  type NodeAnnouncement,
} from "./announcement.js";
import { DEFAULT_TRUST_PROFILE, TrustProfileSchema } from "@mesh/protocol";

/**
 * NIP-78 application-specific data, addressable by `d` tag. Addressable (not
 * ephemeral) because a node that browses once after binding has to find peers
 * that announced before it arrived; relays keep only the newest event per
 * (pubkey, kind, `d`), so re-announcing replaces rather than accumulates.
 */
export const MESH_NOSTR_KIND = 30078;

/** Nostr timestamps are unix seconds; mesh timestamps are milliseconds. */
const MS_PER_SECOND = 1_000;

/** Scopes the address to this protocol so mesh events do not collide with other apps. */
export const MESH_NOSTR_D_TAG = "mesh/1/node";

/**
 * Domain string signed once to derive this node's relay-facing secp256k1 key.
 * Ed25519 signatures are deterministic, so the same mesh identity always
 * derives the same Nostr pubkey without a second key file to manage.
 */
const NOSTR_KEY_DOMAIN = "mesh/1/nostr-discovery-key/v1";
const MAX_BUFFERED_DISCOVERED_PEERS = 256;
const MAX_SEEN_EVENT_IDS = 4_096;
const MAX_IN_FLIGHT_VERIFICATIONS = 16;
const MAX_QUEUED_VERIFICATIONS = 256;
const MAX_ANNOUNCEMENT_CONTENT_CHARS = 8 * 1024;

const RelayUrlSchema = z
  .string()
  .refine(
    (url) => url.startsWith("ws://") || url.startsWith("wss://"),
    "relay must be a ws:// or wss:// url",
  );

const NostrDiscoveryOptionsSchema = z
  .object({
    /**
     * Relays to publish to and read from. Operator-supplied and required —
     * there is no default relay set, because a default would be a central
     * service the mesh depends on (invariant 1).
     */
    relays: z.array(RelayUrlSchema).min(1, "at least one relay url is required"),
    /**
     * The self-claimed node id, used only when there is no identity to derive
     * one from. With an identity the signed announcement takes its id from the
     * key that signs, so passing a different value here is a contradiction
     * rather than an override — it is rejected at advertise() time.
     *
     * Optional so a browse-only handle need not invent one.
     */
    nodeId: z.string().min(1).optional(),
    /** HTTP(S) base url or libp2p multiaddr peers should dial. */
    baseUrl: z.string().min(1),
    /** Signs the announcement so readers can bind `nodeId` to a key. */
    identity: z
      .custom<IdentityProvider>((value) => typeof value === "object" && value !== null)
      .optional(),
    /** Self-declared posture written into the announcement. */
    trustProfile: TrustProfileSchema.default(DEFAULT_TRUST_PROFILE),
    /** How long an announcement stays valid; it is republished at half this. */
    ttlMs: z.number().int().positive().default(600_000),
    /** Drop announcements that carry no Ed25519 signature while browsing. */
    requireSigned: z.boolean().default(true),
    /** How long a relay may take to answer a publish or an initial read. */
    timeoutMs: z.number().int().positive().default(5_000),
    /**
     * When set, a browse accepts announcements only from these node ids
     * (ADR 0022). Checked before signature verification, so a flood of
     * strangers cannot crowd a named announcer out of the verification queue.
     * The id is still bound to its key by verification afterwards.
     */
    announcers: z.array(z.string().min(1)).optional(),
    /** Internal testing seam — production callers omit this. */
    _pool: z.custom<NostrRelayPool>((value) => typeof value === "object" && value !== null).optional(),
    /** Internal testing seam — production callers omit this. */
    _decodeAnnouncement: z
      .custom<typeof decodeAndVerifyNodeAnnouncement>((value) => typeof value === "function")
      .optional(),
  })
  .strict();

export type NostrDiscoveryOptions = z.input<typeof NostrDiscoveryOptionsSchema>;

/**
 * The node id an announcement claims, read without verifying it. Only for
 * deciding whether verification is worth paying for: the claim is bound to a
 * key afterwards, so a stranger naming an allowed id still fails there.
 */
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
  /**
   * Terminators for browses that are still running — `finish()`, not the raw
   * subscription. Closing the subscription alone leaves the iterator's `done`
   * false with its waiters unresolved, so a signal-less browse never returns.
   */
  const liveBrowses = new Set<() => void>();
  const decodeAnnouncement = _decodeAnnouncement ?? decodeAndVerifyNodeAnnouncement;

  function getPool(): NostrRelayPool {
    pool ??= _pool ?? (new SimplePool() as unknown as NostrRelayPool);
    return pool;
  }

  // Derived once and reused, so every announcement lands on the same address.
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
        throw new Error(
          "nostr discovery: nodeId is required to advertise without an identity",
        );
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
        // NIP-40: relays that honour it drop the event when the claim dies.
        ["expiration", String(Math.floor(fields.expiresAtMs / MS_PER_SECOND))],
      ],
      content: encodeNodeAnnouncement(announcement),
    };
    return finalizeEvent(template, await secretKey);
  }

  /**
   * A relay that refused rejects, but one that could not be reached *resolves*
   * with a "connection failure: …" string — so a fulfilled promise is not by
   * itself an accepted announcement.
   */
  function describePublish(result: PromiseSettledResult<string>): string | null {
    if (result.status === "rejected") {
      const reason = result.reason as Error | undefined;
      return reason?.message ?? String(result.reason);
    }
    return result.value.startsWith("connection failure:") ? result.value : null;
  }

  /** Returns the relays that accepted; rejects only when every relay refused. */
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
        // An announcement expires on purpose, so a live node has to restate it.
        refreshTimer = setInterval(() => {
          void publishToAnyRelay().catch(() => {
            // A relay that went away is not this node's problem to crash over.
          });
        }, Math.max(MS_PER_SECOND, Math.floor(ttlMs / 2)));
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
              // The same announcement arrives once per relay that has it.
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

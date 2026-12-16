import { BYTES_PER_KIB, createBrowseQueue } from "@mesh/domain";
import type { Event as NostrEvent } from "nostr-tools/core";
import type { Filter } from "nostr-tools/filter";
import type { DiscoveredPeer, decodeAndVerifyNodeAnnouncement } from "./announcement.js";
import { MESH_NOSTR_D_TAG, MESH_NOSTR_KIND } from "./event-kind.js";
import type { NostrRelayPool } from "./relay-pool.js";

const MAX_BUFFERED_DISCOVERED_PEERS = 256;
const MAX_SEEN_EVENT_IDS = 4_096;
const MAX_IN_FLIGHT_VERIFICATIONS = 16;
const MAX_QUEUED_VERIFICATIONS = 256;
const MAX_ANNOUNCEMENT_CONTENT_KIB = 8;
const MAX_ANNOUNCEMENT_CONTENT_CHARS = MAX_ANNOUNCEMENT_CONTENT_KIB * BYTES_PER_KIB;

export interface BrowseSettings {
  relays: string[];
  timeoutMs: number;
  requireSigned: boolean;
  /** Null accepts an announcement from anyone. */
  allowedAnnouncers: Set<string> | null;
  decodeAnnouncement: typeof decodeAndVerifyNodeAnnouncement;
  getPool: () => NostrRelayPool;
  liveBrowses: Set<() => void>;
}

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

/** Verifies announcements a few at a time, holding a bounded backlog. */
function createVerifier(
  settings: BrowseSettings,
  isDone: () => boolean,
  emit: (peer: DiscoveredPeer) => void,
) {
  const backlog: string[] = [];
  let pending = 0;

  function start(): void {
    while (!isDone() && pending < MAX_IN_FLIGHT_VERIFICATIONS && backlog.length > 0) {
      const content = backlog.shift();
      if (content === undefined) return;
      pending += 1;
      void settings
        .decodeAnnouncement(content, { requireSigned: settings.requireSigned })
        .then((result) => {
          if (result.ok) emit(result.value);
        })
        .catch(() => {
          // Invalid relay data must not surface as an unhandled rejection.
        })
        .finally(() => {
          pending -= 1;
          start();
        });
    }
  }

  return {
    isFull: (): boolean => pending + backlog.length >= MAX_QUEUED_VERIFICATIONS,
    add(content: string): void {
      backlog.push(content);
      start();
    },
    clear(): void {
      backlog.length = 0;
    },
  };
}

/** Remembers recent event ids; returns false for one already seen. */
function createSeenFilter(): (id: string) => boolean {
  const seen = new Set<string>();
  return (id) => {
    if (seen.has(id)) return false;
    seen.add(id);
    if (seen.size > MAX_SEEN_EVENT_IDS) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    return true;
  };
}

function isAllowed(settings: BrowseSettings, content: string): boolean {
  if (content.length > MAX_ANNOUNCEMENT_CONTENT_CHARS) return false;
  const { allowedAnnouncers } = settings;
  return allowedAnnouncers === null || allowedAnnouncers.has(announcedNodeId(content) ?? "");
}

export function startBrowse(
  settings: BrowseSettings,
  signal: AbortSignal | undefined,
): AsyncIterator<DiscoveredPeer> {
  let subscription: { close(reason?: string): void } | null = null;
  const queue = createBrowseQueue<DiscoveredPeer>(MAX_BUFFERED_DISCOVERED_PEERS, () => {
    settings.liveBrowses.delete(queue.finish);
    verifier.clear();
    signal?.removeEventListener("abort", queue.finish);
    subscription?.close();
    subscription = null;
  });
  const verifier = createVerifier(settings, () => queue.done, queue.push);
  const firstSighting = createSeenFilter();

  const onevent = (event: NostrEvent): void => {
    if (queue.done || verifier.isFull() || !isAllowed(settings, event.content)) return;
    if (firstSighting(event.id)) verifier.add(event.content);
  };
  const filter: Filter = {
    kinds: [MESH_NOSTR_KIND],
    "#d": [MESH_NOSTR_D_TAG],
  };

  subscription = settings
    .getPool()
    .subscribe(settings.relays, filter, { maxWait: settings.timeoutMs, onevent });
  settings.liveBrowses.add(queue.finish);

  if (signal?.aborted === true) {
    queue.finish();
  } else {
    signal?.addEventListener("abort", queue.finish, { once: true });
  }
  return queue.iterator();
}

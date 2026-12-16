import type { Event as NostrEvent } from "nostr-tools/core";
import type { Filter } from "nostr-tools/filter";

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

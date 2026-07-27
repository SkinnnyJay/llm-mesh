import type { Event as NostrEvent } from "nostr-tools/core";
import { matchFilter, type Filter } from "nostr-tools/filter";
import { verifyEvent } from "nostr-tools/pure";
import type { NostrRelayPool } from "../src/nostr-discovery.js";

interface Subscriber {
  relays: string[];
  filter: Filter;
  onevent?: (event: NostrEvent) => void;
}

export interface FakeRelayPool extends NostrRelayPool {
  /** Relay urls that reject every publish, standing in for a relay saying no. */
  readonly refusing: Set<string>;
  /**
   * Relay urls that cannot be connected to. `SimplePool` reports these by
   * *resolving* with a "connection failure: …" string rather than rejecting,
   * which is the trap this stand-in exists to reproduce.
   */
  readonly unreachable: Set<string>;
  /** Every event a relay accepted, in publish order. */
  readonly accepted: NostrEvent[];
  /** Events currently retrievable, after addressable replacement. */
  storedEvents(): NostrEvent[];
  readonly openSubscriptions: number;
  readonly destroyed: boolean;
}

/**
 * An in-memory stand-in for a set of Nostr relays: it enforces the two relay
 * behaviours this adapter depends on — signature checking and addressable
 * replacement per (pubkey, kind, `d`) — and nothing else. Real signing and real
 * verification still run; only the websocket is absent.
 */
export function createFakeRelayPool(): FakeRelayPool {
  const stored = new Map<string, NostrEvent>();
  const subscribers = new Set<Subscriber>();
  const accepted: NostrEvent[] = [];
  const refusing = new Set<string>();
  const unreachable = new Set<string>();
  let destroyed = false;

  function addressOf(event: NostrEvent): string {
    const dTag = event.tags.find(([name]) => name === "d")?.[1] ?? "";
    return `${event.pubkey}|${event.kind}|${dTag}`;
  }

  return {
    refusing,
    unreachable,
    accepted,
    get destroyed() {
      return destroyed;
    },
    get openSubscriptions() {
      return subscribers.size;
    },
    storedEvents() {
      return [...stored.values()];
    },

    publish(relays: string[], event: NostrEvent): Promise<string>[] {
      return relays.map(async (url) => {
        if (unreachable.has(url)) return `connection failure: ${url} is unreachable`;
        if (refusing.has(url)) throw new Error(`relay ${url} refused: policy`);
        if (!verifyEvent(event)) throw new Error(`relay ${url} refused: bad signature`);
        stored.set(addressOf(event), event);
        accepted.push(event);
        for (const subscriber of subscribers) {
          if (subscriber.relays.includes(url) && matchFilter(subscriber.filter, event)) {
            subscriber.onevent?.(event);
          }
        }
        return "ok";
      });
    },

    subscribe(relays, filter, params) {
      const subscriber: Subscriber = {
        relays,
        filter,
        ...(params.onevent === undefined ? {} : { onevent: params.onevent }),
      };
      subscribers.add(subscriber);
      // Stored events reach a late subscriber, like a relay replaying history.
      for (const event of stored.values()) {
        if (matchFilter(filter, event)) params.onevent?.(event);
      }
      params.oneose?.();
      return {
        close() {
          subscribers.delete(subscriber);
        },
      };
    },

    destroy() {
      destroyed = true;
      subscribers.clear();
    },
  };
}

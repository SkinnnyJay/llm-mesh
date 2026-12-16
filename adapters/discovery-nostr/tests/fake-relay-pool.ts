import type { Event as NostrEvent } from "nostr-tools/core";
import { type Filter, matchFilter } from "nostr-tools/filter";
import { verifyEvent } from "nostr-tools/pure";
import type { NostrRelayPool } from "../src/nostr-discovery.js";

interface Subscriber {
  relays: string[];
  filter: Filter;
  onevent?: (event: NostrEvent) => void;
}

export type RelayFault =
  | "refuse"
  | "unreachable"
  | "rate-limited"
  | "silent-drop"
  | "stall"
  | "ignore-filter";

export interface FakeRelayPool extends NostrRelayPool {
  readonly faults: Map<string, RelayFault>;
  readonly accepted: NostrEvent[];
  storedEvents(): NostrEvent[];
  readonly openSubscriptions: number;
  readonly destroyed: boolean;
}

export function createFakeRelayPool(): FakeRelayPool {
  const stored = new Map<string, NostrEvent>();
  const subscribers = new Set<Subscriber>();
  const accepted: NostrEvent[] = [];
  const faults = new Map<string, RelayFault>();
  let destroyed = false;

  function delivers(subscriber: Subscriber, event: NostrEvent, via?: string): boolean {
    return (via === undefined ? subscriber.relays : [via]).some((url) => {
      const fault = faults.get(url);
      if (fault === "stall") return false;
      return fault === "ignore-filter" || matchFilter(subscriber.filter, event);
    });
  }

  function addressOf(event: NostrEvent): string {
    const dTag = event.tags.find(([name]) => name === "d")?.[1] ?? "";
    return `${event.pubkey}|${event.kind}|${dTag}`;
  }

  /** The answer a faulty relay gives, or null when the relay takes the event. */
  function faultAnswer(url: string, event: NostrEvent): string | null {
    const fault = faults.get(url);
    if (fault === "unreachable") return `connection failure: ${url} is unreachable`;
    if (fault === "refuse") throw new Error(`relay ${url} refused: policy`);
    if (!verifyEvent(event)) throw new Error(`relay ${url} refused: bad signature`);
    if (fault === "rate-limited") {
      throw new Error(`relay ${url} refused: rate-limited`);
    }
    return fault === "silent-drop" ? "ok" : null;
  }

  function publishTo(url: string, event: NostrEvent): string {
    const answer = faultAnswer(url, event);
    if (answer !== null) return answer;
    stored.set(addressOf(event), event);
    accepted.push(event);
    for (const subscriber of subscribers) {
      if (subscriber.relays.includes(url) && delivers(subscriber, event, url)) {
        subscriber.onevent?.(event);
      }
    }
    return "ok";
  }

  return {
    faults,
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
      return relays.map(async (url) => publishTo(url, event));
    },

    subscribe(relays, filter, params) {
      const subscriber: Subscriber = {
        relays,
        filter,
        ...(params.onevent === undefined ? {} : { onevent: params.onevent }),
      };
      subscribers.add(subscriber);
      for (const event of stored.values()) {
        if (delivers(subscriber, event)) params.onevent?.(event);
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

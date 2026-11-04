import type { Event as NostrEvent } from "nostr-tools/core";
import { matchFilter, type Filter } from "nostr-tools/filter";
import { verifyEvent } from "nostr-tools/pure";
import type { NostrRelayPool } from "../src/nostr-discovery.js";

interface Subscriber {
  relays: string[];
  filter: Filter;
  onevent?: (event: NostrEvent) => void;
}

/**
 * How one relay misbehaves. A relay has at most one fault, so this is a value
 * per url rather than membership in several sets: those could contradict each
 * other (a url in both `refusing` and `unreachable` silently resolved as
 * unreachable, losing the very distinction this stand-in exists to reproduce),
 * and their precedence lived only in the order of the checks below.
 *
 * - `refuse`      — relay says no (rejects)
 * - `unreachable` — SimplePool *resolves* with a "connection failure: …" string
 *                   rather than rejecting; that is the trap being reproduced
 * - `rate-limited`— relay refuses further publishes
 * - `silent-drop` — acknowledges the publish but never stores or forwards
 * - `stall`       — accepts the subscription and then sends nothing, ever
 * - `ignore-filter` — forwards every event it holds, whatever the subscription
 *                   asked for, as a relay that does not honour filters would
 */
export type RelayFault =
  | "refuse"
  | "unreachable"
  | "rate-limited"
  | "silent-drop"
  | "stall"
  | "ignore-filter";

export interface FakeRelayPool extends NostrRelayPool {
  /** Per-relay misbehaviour; a url that is absent is a healthy relay. */
  readonly faults: Map<string, RelayFault>;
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
  const faults = new Map<string, RelayFault>();
  let destroyed = false;

  /**
   * Whether a relay hands `event` to this subscriber: `via` when the event
   * just arrived at that relay, otherwise any relay the subscriber reads.
   */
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
      return relays.map(async (url) => {
        const fault = faults.get(url);
        if (fault === "unreachable") return `connection failure: ${url} is unreachable`;
        if (fault === "refuse") throw new Error(`relay ${url} refused: policy`);
        if (!verifyEvent(event)) throw new Error(`relay ${url} refused: bad signature`);
        if (fault === "rate-limited") {
          throw new Error(`relay ${url} refused: rate-limited`);
        }
        // silent-drop acknowledges without storing or forwarding.
        if (fault === "silent-drop") return "ok";
        stored.set(addressOf(event), event);
        accepted.push(event);
        for (const subscriber of subscribers) {
          if (subscriber.relays.includes(url) && delivers(subscriber, event, url)) {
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

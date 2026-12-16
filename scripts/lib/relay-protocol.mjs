// What the relay test double answers to each Nostr client message.

import { matchFilter } from "nostr-tools/filter";
import { verifyEvent } from "nostr-tools/pure";

const EVENT_MESSAGE = "EVENT";

const ADDRESSABLE_KIND_MIN = 30_000;
const ADDRESSABLE_KIND_END = 40_000;

function isAddressable(kind) {
  return kind >= ADDRESSABLE_KIND_MIN && kind < ADDRESSABLE_KIND_END;
}

function addressOf(event) {
  if (!isAddressable(event.kind)) return `id:${event.id}`;
  const dTag = event.tags.find(([name]) => name === "d")?.[1] ?? "";
  return `${event.pubkey}|${event.kind}|${dTag}`;
}

/** The OK frame's accepted flag and reason when the relay is set up to not store this event. */
function scriptedAnswer(relay, event) {
  if (!verifyEvent(event)) return [false, "invalid: bad signature"];
  if (relay.refusePublish) return [false, "blocked: refuse-publish"];
  if (relay.acceptedCount >= relay.rateLimit) return [false, "rate-limited: too many events"];
  return relay.silentDrop ? [true, ""] : null;
}

function broadcast(relay, event) {
  for (const other of relay.clients) {
    for (const [subId, filters] of other.subscriptions) {
      if (filters.some((filter) => matchFilter(filter, event))) {
        other.send([EVENT_MESSAGE, subId, event]);
      }
    }
  }
}

function publish(relay, client, message) {
  const event = message[1];
  const scripted = scriptedAnswer(relay, event);
  if (scripted !== null) {
    client.send(["OK", event?.id ?? "", ...scripted]);
    return;
  }
  relay.acceptedCount += 1;
  relay.stored.set(addressOf(event), event);
  client.send(["OK", event.id, true, ""]);
  broadcast(relay, event);
}

function subscribe(relay, client, message) {
  const subId = message[1];
  const filters = message.slice(2);
  client.subscriptions.set(subId, filters);
  for (const event of relay.stored.values()) {
    if (filters.some((filter) => matchFilter(filter, event))) {
      client.send([EVENT_MESSAGE, subId, event]);
    }
  }
  client.send(["EOSE", subId]);
}

function unsubscribe(_relay, client, message) {
  client.subscriptions.delete(message[1]);
  client.send(["CLOSED", message[1], ""]);
}

const HANDLERS = new Map([
  [EVENT_MESSAGE, publish],
  ["REQ", subscribe],
  ["CLOSE", unsubscribe],
]);

export function handleMessage(relay, client, message) {
  if (!Array.isArray(message)) return;
  HANDLERS.get(message[0])?.(relay, client, message);
}

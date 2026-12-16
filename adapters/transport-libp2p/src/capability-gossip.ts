import type { Libp2p } from "@libp2p/interface";
import { MS_PER_MINUTE } from "@mesh/domain";
import {
  encodeCapabilityRecord,
  GOSSIP_CAPABILITIES_TOPIC,
  signCapabilityRecord,
} from "./gossip.js";
import type { Libp2pPeerTransportOptions } from "./types.js";

const CAPABILITY_TTL_MINUTES = 5;
const CAPABILITY_TTL_MS = CAPABILITY_TTL_MINUTES * MS_PER_MINUTE;

interface PubSubHandle {
  publish(topic: string, data: Uint8Array): Promise<unknown>;
  subscribe(topic: string): void;
  unsubscribe(topic: string): void;
  addEventListener(event: string, listener: (event: CustomEvent) => void): void;
  removeEventListener(event: string, listener: (event: CustomEvent) => void): void;
}

export function getPubSub(libp2p: Libp2p): PubSubHandle | null {
  const service = libp2p.services.pubsub;
  return isPubSubHandle(service) ? service : null;
}

function isPubSubHandle(service: unknown): service is PubSubHandle {
  if (typeof service !== "object" || service === null) return false;
  const candidate = service as Record<string, unknown>;
  return (
    typeof candidate.publish === "function" &&
    typeof candidate.subscribe === "function" &&
    typeof candidate.unsubscribe === "function" &&
    typeof candidate.addEventListener === "function" &&
    typeof candidate.removeEventListener === "function"
  );
}

export async function publishLocalCapabilities(
  libp2p: Libp2p,
  options: Libp2pPeerTransportOptions,
): Promise<void> {
  if (options.identity === undefined || options.getCapabilities === undefined) return;
  const pubsub = getPubSub(libp2p);
  if (pubsub === null) return;

  const caps = await options.getCapabilities();
  const peerId = libp2p.peerId.toString();
  const now = Date.now();
  const record = await signCapabilityRecord(
    {
      protocol: "mesh/1",
      nodeId: caps.nodeId,
      peerId,
      executors: caps.executors,
      trustProfile: caps.trustProfile,
      issuedAtMs: now,
      expiresAtMs: now + CAPABILITY_TTL_MS,
      publicKeyHex: Buffer.from(await options.identity.getPublicKey()).toString("hex"),
    },
    options.identity,
  );
  await pubsub.publish(GOSSIP_CAPABILITIES_TOPIC, encodeCapabilityRecord(record));
}

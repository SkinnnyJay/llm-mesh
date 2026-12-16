import { MS_PER_SECOND } from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import type { TrustProfileSchema } from "@mesh/protocol";
import type { EventTemplate, Event as NostrEvent } from "nostr-tools/core";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import type { z } from "zod";
import {
  encodeNodeAnnouncement,
  type NodeAnnouncement,
  signNodeAnnouncement,
} from "./announcement.js";
import { MESH_NOSTR_D_TAG, MESH_NOSTR_KIND } from "./event-kind.js";

const NOSTR_KEY_DOMAIN = "mesh/1/nostr-discovery-key/v1";

export interface AnnouncementSource {
  nodeId: string | undefined;
  baseUrl: string;
  identity: IdentityProvider | undefined;
  trustProfile: z.output<typeof TrustProfileSchema>;
  ttlMs: number;
}

/** Derived from the node identity so the relay-facing key is stable; random without one. */
export async function deriveSecretKey(identity: IdentityProvider | undefined): Promise<Uint8Array> {
  if (identity === undefined) return generateSecretKey();
  const proof = await identity.sign(new TextEncoder().encode(NOSTR_KEY_DOMAIN));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", proof));
}

async function describeSelf(source: AnnouncementSource, nowMs: number): Promise<NodeAnnouncement> {
  const { nodeId, baseUrl, identity, trustProfile, ttlMs } = source;
  const fields = {
    protocol: "mesh/1" as const,
    baseUrl,
    trustProfile,
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };
  if (identity === undefined) {
    if (nodeId === undefined) {
      throw new Error("nostr discovery: nodeId is required to advertise without an identity");
    }
    return { ...fields, nodeId };
  }
  const signed = await signNodeAnnouncement(fields, identity);
  if (nodeId !== undefined && nodeId !== signed.nodeId) {
    throw new Error(
      "nostr discovery: nodeId does not match the identity that signs the announcement",
    );
  }
  return signed;
}

export async function buildAnnouncementEvent(
  source: AnnouncementSource,
  secretKey: Promise<Uint8Array>,
  nowMs: number,
): Promise<NostrEvent> {
  const announcement = await describeSelf(source, nowMs);
  const template: EventTemplate = {
    kind: MESH_NOSTR_KIND,
    created_at: Math.floor(nowMs / MS_PER_SECOND),
    tags: [
      ["d", MESH_NOSTR_D_TAG],
      ["expiration", String(Math.floor((nowMs + source.ttlMs) / MS_PER_SECOND))],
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

/** Resolves to the relays that accepted, and throws when none did. */
export async function acceptedRelays(
  relays: string[],
  publishes: Promise<string>[],
): Promise<string[]> {
  const results = await Promise.allSettled(publishes);
  const failures = results.map(describePublish);
  const accepted = relays.filter((_, index) => failures[index] === null);
  if (accepted.length > 0) return accepted;
  throw new Error(
    `no nostr relay accepted the announcement (${relays.length} tried): ${failures.join("; ")}`,
  );
}

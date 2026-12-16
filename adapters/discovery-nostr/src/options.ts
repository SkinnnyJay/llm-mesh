import { MS_PER_MINUTE, MS_PER_SECOND } from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import { DEFAULT_TRUST_PROFILE, TrustProfileSchema } from "@mesh/protocol";
import { z } from "zod";
import type { decodeAndVerifyNodeAnnouncement } from "./announcement.js";
import type { NostrRelayPool } from "./relay-pool.js";

const DEFAULT_ANNOUNCEMENT_TTL_MS = 10 * MS_PER_MINUTE;
const DEFAULT_RELAY_TIMEOUT_SECONDS = 5;
const DEFAULT_RELAY_TIMEOUT_MS = DEFAULT_RELAY_TIMEOUT_SECONDS * MS_PER_SECOND;

const RelayUrlSchema = z
  .string()
  .refine(
    (url) => url.startsWith("ws://") || url.startsWith("wss://"),
    "relay must be a ws:// or wss:// url",
  );

export const NostrDiscoveryOptionsSchema = z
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

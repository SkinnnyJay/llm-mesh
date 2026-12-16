/** What may leave the process in a log line: the redaction paths and the field allowlist. */
export const REDACT_PATHS = [
  "prompt",
  "prompts",
  "output",
  // `text` carries model output (ExecutionEvent) and transcript turns
  // (SessionCheckpoint/SessionRecord). pino's `*` matches exactly one level, so
  // the nested forms have to be listed too.
  "text",
  "secret",
  "apiKey",
  "privateKey",
  "signature",
  "checkpoint",
  "recentMessages",
  "payload",
  "envelope",
  "*.prompt",
  "*.output",
  "*.secret",
  "*.apiKey",
  "*.privateKey",
  "*.signature",
  "*.payload",
  "*.text",
  "*.*.text",
  "*.recentMessages",
  "*.checkpoint",
  "*.envelope",
];

const MESH_LOG_FIELDS = new Set([
  "baseUrl",
  "checkpointVersion",
  "component",
  "errorCode",
  "event",
  "executor",
  "from",
  "issuerNodeId",
  "libp2pUrl",
  "mdns",
  "message",
  "nodeId",
  "nostr",
  "peer",
  "peerCount",
  "policyDigest",
  "private",
  "reason",
  "relayCount",
  "remainingMs",
  "requestId",
  "sender",
  "sessionId",
  "source",
  "to",
  "transport",
  "trustProfile",
  "url",
  "version",
]);

/** Exposed so a test can prove no call site logs a field this set omits. */
export const MESH_LOG_FIELD_NAMES: readonly string[] = [...MESH_LOG_FIELDS].sort();

const UNLISTED = "[UNLISTED]";

function isPrimitive(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

const PROTOTYPE_FIELD_NAMES = new Set(Object.getOwnPropertyNames(Object.prototype));

function writableKey(key: string): string {
  return PROTOTYPE_FIELD_NAMES.has(key) ? `unlisted_${key}` : key;
}

export function safeFields(obj: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    out[writableKey(key)] = MESH_LOG_FIELDS.has(key) && isPrimitive(value) ? value : UNLISTED;
  }
  return out;
}

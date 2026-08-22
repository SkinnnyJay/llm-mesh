import { randomUUID } from "node:crypto";
import path from "node:path";
import { asRequestId, asSessionId } from "@mesh/domain";
import {
  createWebCryptoIdentity,
  loadOrCreateIdentity,
  type IdentityProvider,
} from "@mesh/identity";
import { createSilentLogger, type MeshLogger } from "@mesh/logging";
import { getMeshTracer } from "@mesh/observability";
import {
  canonicalBytes,
  computePolicyDigest,
  effectiveDataPolicy,
  type DataPolicy,
  type Envelope,
  type SignableEnvelope,
  type ExecutionEvent,
} from "@mesh/protocol";
import { createHttpPeerTransport, fetchCapabilities } from "@mesh/transport-http";
import { z } from "zod";
import { fetchAndVerifyAttestation } from "./attest.js";

const EXPIRES_IN_MS = 60_000;

/**
 * Where a client keeps its signing key when it has somewhere to keep it.
 * Beside the checkpoint cache rather than under `$HOME`, so a run with a
 * throwaway state dir leaves nothing behind and the demo scripts stay
 * hermetic.
 */
const CLIENT_IDENTITY_FILE = "client-identity.json";

const ChatOptionsSchema = z
  .object({
    url: z.url(),
    message: z.string().min(1),
    sessionId: z.string().min(1).optional(),
    private: z.boolean().default(false),
    /**
     * When true, POST challenge–response attestation and verify before any
     * prompt bytes leave this process. Off by default; software claims stay advisory.
     */
    requireAttestation: z.boolean().default(false),
    /** Optional pin checked after crypto verify. */
    expectedNodeId: z.string().min(1).optional(),
    /**
     * Where to persist this client's signing key. Without it the identity is
     * per-invocation, which is the historical behaviour and fine for one-shot
     * chats — but it means every request arrives from a different sender, so
     * anything that names a client (a grant, a replay window) needs this set.
     */
    stateDir: z.string().min(1).optional(),
  })
  .strict();

export type ChatOptions = z.input<typeof ChatOptionsSchema>;

/**
 * Consumer of the canonical execution event stream. The promise is awaited so
 * interactive renderers can apply backpressure instead of buffering output.
 */
export interface ChatExecutionOptions {
  onEvent?: (event: ExecutionEvent) => void | Promise<void>;
}

/**
 * The node admitted the request far enough to answer with a mesh error code.
 * Carrying the code lets callers tell a refusal apart from an outage.
 */
export class NodeRejectedError extends Error {
  /** The `MeshErrorCode` the node put on the wire. */
  readonly code: string;
  /** Optional public reason from the node (never contains prompts). */
  readonly reason: string | undefined;

  constructor(code: string, reason?: string) {
    const detail =
      reason !== undefined && reason.length > 0 && reason !== code
        ? `${code}: ${reason}`
        : code;
    super(`node rejected the request: ${detail}`);
    this.name = "NodeRejectedError";
    this.code = code;
    this.reason = reason;
  }
}

/** Sends a signed prompt to a node and returns the joined token text. */
export async function chat(
  options: ChatOptions,
  logger: MeshLogger = createSilentLogger(),
  execution: ChatExecutionOptions = {},
): Promise<string> {
  const {
    url,
    message,
    sessionId,
    private: isPrivate,
    requireAttestation,
    expectedNodeId,
    stateDir,
  } = ChatOptionsSchema.parse(options);
  const baseUrl = url.replace(/\/+$/, "");

  // Policy before plaintext: when opted in, prove speaker+freshness before
  // signing or dialing. Does not feed admission on the node.
  if (requireAttestation) {
    await fetchAndVerifyAttestation(baseUrl, {
      ...(expectedNodeId !== undefined ? { expectedNodeId } : {}),
    });
  }

  const identity =
    stateDir === undefined
      ? await createWebCryptoIdentity()
      : await loadOrCreateIdentity(path.join(stateDir, CLIENT_IDENTITY_FILE));
  const envelope = await signChatEnvelope(identity, message, sessionId, isPrivate);

  const log = logger.child({ component: "mesh-client" });
  log.info({
    event: "client.request",
    url: baseUrl,
    sessionId: envelope.sessionId as string,
    requestId: envelope.requestId as string,
    private: isPrivate,
  });

  const requestSpan = getMeshTracer("mesh-client").startSpan("mesh.client.request", {
    requestId: envelope.requestId as string,
    sessionId: envelope.sessionId as string,
  });

  await fetchCapabilities(baseUrl);

  const transport = createHttpPeerTransport();
  try {
    const connection = await transport.dial(baseUrl);
    const tokens: string[] = [];
    for await (const event of connection.execute(envelope)) {
      await execution.onEvent?.(event);
      if (event.type === "token") {
        tokens.push(event.text);
      }
      if (event.type === "failed") {
        requestSpan.setError(event.error.code);
        log.error({
          event: "client.rejected",
          url: baseUrl,
          sessionId: envelope.sessionId as string,
          requestId: envelope.requestId as string,
          errorCode: event.error.code,
        });
        throw new NodeRejectedError(event.error.code, event.error.message);
      }
    }
    return tokens.join("");
  } finally {
    requestSpan.end();
    await transport.close();
  }
}

async function signChatEnvelope(
  identity: IdentityProvider,
  prompt: string,
  sessionId: string | undefined,
  isPrivate: boolean,
): Promise<Envelope> {
  // Secret-like prompts are signed as private so policyDigest matches placement.
  const policy: DataPolicy = effectiveDataPolicy(
    isPrivate
      ? { localOnly: false, sensitivity: "private" }
      : { localOnly: false },
    prompt,
  );
  const issuedAtMs = Date.now();
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: `msg_${randomUUID()}`,
    sender: await identity.getNodeId(),
    senderPublicKey: bytesToHex(await identity.getPublicKey()),
    payloadType: "chat",
    issuedAtMs,
    expiresAtMs: issuedAtMs + EXPIRES_IN_MS,
    nonce: randomUUID(),
    sessionId: asSessionId(sessionId ?? `session_${randomUUID()}`),
    requestId: asRequestId(`req_${randomUUID()}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
  };
  const signature = await identity.sign(
    canonicalBytes(unsigned),
  );

  return { ...unsigned, signature: bytesToHex(signature) };
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

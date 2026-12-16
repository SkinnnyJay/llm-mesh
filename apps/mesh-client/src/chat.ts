import path from "node:path";
import { createWebCryptoIdentity, loadOrCreateIdentity } from "@mesh/identity";
import { createSilentLogger, type MeshLogger } from "@mesh/logging";
import { getMeshTracer } from "@mesh/observability";
import type { Envelope, ExecutionEvent } from "@mesh/protocol";
import { createHttpPeerTransport, fetchCapabilities } from "@mesh/transport-http";
import { z } from "zod";
import { fetchAndVerifyAttestation } from "./attest.js";
import { readGrantFile, signChatEnvelope } from "./chat-envelope.js";
import { CLIENT_NAME } from "./client-name.js";

const CLIENT_IDENTITY_FILE = "client-identity.json";

const ChatOptionsSchema = z
  .object({
    url: z.url(),
    message: z.string().min(1),
    sessionId: z.string().min(1).optional(),
    private: z.boolean().default(false),
    requireAttestation: z.boolean().default(false),
    expectedNodeId: z.string().min(1).optional(),
    stateDir: z.string().min(1).optional(),
    grantPath: z.string().min(1).optional(),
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
      reason !== undefined && reason.length > 0 && reason !== code ? `${code}: ${reason}` : code;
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
    grantPath,
  } = ChatOptionsSchema.parse(options);

  if (grantPath !== undefined && stateDir === undefined) {
    throw new Error(
      "mesh-client: --grant requires --state-dir; a grant names a subject, and without a persistent key there is no stable subject to name",
    );
  }
  const baseUrl = url.replace(/\/+$/, "");

  if (requireAttestation) {
    await fetchAndVerifyAttestation(baseUrl, {
      ...(expectedNodeId !== undefined ? { expectedNodeId } : {}),
    });
  }

  const identity =
    stateDir === undefined
      ? await createWebCryptoIdentity()
      : await loadOrCreateIdentity(path.join(stateDir, CLIENT_IDENTITY_FILE));
  const grant = grantPath === undefined ? undefined : await readGrantFile(grantPath);
  const envelope = await signChatEnvelope(identity, message, sessionId, isPrivate, grant);

  const log = logger.child({ component: CLIENT_NAME });
  log.info({
    event: "client.request",
    url: baseUrl,
    sessionId: envelope.sessionId as string,
    requestId: envelope.requestId as string,
    private: isPrivate,
  });

  return exchange(baseUrl, envelope, log, execution);
}

/** Sends the signed envelope and collects the streamed answer. */
async function exchange(
  baseUrl: string,
  envelope: Envelope,
  log: MeshLogger,
  execution: ChatExecutionOptions,
): Promise<string> {
  const requestSpan = getMeshTracer(CLIENT_NAME).startSpan("mesh.client.request", {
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

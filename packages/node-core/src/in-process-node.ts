import {
  MeshErrorCode,
  err,
  ok,
  publicError,
  type PublicMeshError,
  type RequestId,
  type Result,
  type SessionId,
} from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import type { SessionRecord, SessionStore } from "@mesh/sessions";
import {
  MESH_PROTOCOL,
  SessionCheckpointSchema,
  buildSignableCheckpoint,
  computeCheckpointDigest,
  type ConsumedMessage,
  type ExecutionEvent,
  type Envelope,
  type PeerConnection,
  type SessionCheckpoint,
} from "@mesh/protocol";
import type { Executor } from "./executor.js";
import { admitEnvelope } from "./admission.js";
import { signCheckpoint, verifyCheckpoint } from "./checkpoint.js";
import { bytesToHex } from "./hex.js";
import { placeWork, type PeerRef } from "./placement.js";
import type { ReplayMemory } from "./replay-memory.js";

export interface InProcessNodeOptions {
  identity: IdentityProvider;
  executor: Executor;
  replayMemory: ReplayMemory;
  sessionStore: SessionStore;
  clock?: () => number;
  peers?: readonly PeerRef[];
  dial?: (baseUrl: string) => Promise<PeerConnection>;
  /** When non-empty, only these node ids may hand this node a checkpoint. */
  allowedCheckpointIssuers?: readonly string[];
}

export interface HandleOptions {
  resumeFromSequence?: number;
  signal?: AbortSignal;
}

export interface InProcessNode {
  handle(
    envelope: Envelope,
    options?: HandleOptions,
  ): AsyncIterable<ExecutionEvent>;
  /** Last signed checkpoint this node produced or accepted for the session. */
  exportCheckpoint(sessionId: SessionId): SessionCheckpoint | null;
  rehydrateCheckpoint(
    checkpoint: SessionCheckpoint,
  ): Promise<Result<void, PublicMeshError>>;
}

export function createInProcessNode(
  options: InProcessNodeOptions,
): InProcessNode {
  if (
    options.peers !== undefined &&
    options.peers.length > 0 &&
    options.dial === undefined
  ) {
    throw new TypeError("mesh node: peers configured without a dial function");
  }

  const historyByRequestId = new Map<string, readonly ExecutionEvent[]>();
  const checkpointsBySessionId = new Map<string, SessionCheckpoint>();
  const consumedBySessionId = new Map<string, ConsumedMessage[]>();

  return {
    handle(envelope, handleOptions = {}) {
      return handleEnvelope(
        envelope,
        handleOptions,
        options,
        historyByRequestId,
        checkpointsBySessionId,
        consumedBySessionId,
      );
    },
    exportCheckpoint(sessionId) {
      return checkpointsBySessionId.get(sessionId) ?? null;
    },
    rehydrateCheckpoint(checkpoint) {
      return rehydrateCheckpoint(
        checkpoint,
        options,
        checkpointsBySessionId,
        consumedBySessionId,
      );
    },
  };
}

function isResumeWithCache(
  resumeFromSequence: number | undefined,
  requestId: string,
  historyByRequestId: Map<string, readonly ExecutionEvent[]>,
): boolean {
  return resumeFromSequence !== undefined && historyByRequestId.has(requestId);
}

async function* handleEnvelope(
  envelope: Envelope,
  handleOptions: HandleOptions,
  options: InProcessNodeOptions,
  historyByRequestId: Map<string, readonly ExecutionEvent[]>,
  checkpointsBySessionId: Map<string, SessionCheckpoint>,
  consumedBySessionId: Map<string, ConsumedMessage[]>,
): AsyncIterable<ExecutionEvent> {
  const skipReplay = isResumeWithCache(
    handleOptions.resumeFromSequence,
    envelope.requestId as string,
    historyByRequestId,
  );

  const admitted = await admitEnvelope(envelope, {
    identity: options.identity,
    replayMemory: options.replayMemory,
    skipReplay,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  if (!admitted.ok) {
    yield failureEvent(envelope.requestId, admitted.error);
    return;
  }

  if (isResumeWithCache(handleOptions.resumeFromSequence, admitted.value.requestId, historyByRequestId)) {
    const cachedEvents = historyByRequestId.get(admitted.value.requestId)!;
    for (const event of cachedEvents) {
      if (event.sequence > handleOptions.resumeFromSequence!) {
        yield event;
      }
    }
    return;
  }

  await options.replayMemory.remember(
    admitted.value.sender,
    admitted.value.messageId,
    admitted.value.expiresAtMs,
  );
  rememberConsumed(consumedBySessionId, admitted.value);

  const placement = placeWork({
    peers: options.peers ?? [],
    policy: admitted.value.payload.policy,
  });
  if (placement.mode === "deny") {
    yield failureEvent(
      admitted.value.requestId,
      publicError(MeshErrorCode.PolicyDeny, "no owned peer for private work"),
    );
    return;
  }
  if (placement.mode === "forward") {
    yield* forwardEnvelope(
      envelope,
      handleOptions,
      placement.baseUrl,
      options.dial!,
      admitted.value.requestId,
    );
    return;
  }

  const events: ExecutionEvent[] = [];
  const assistantTokens: string[] = [];
  for await (const event of options.executor.execute({
    requestId: admitted.value.requestId as RequestId,
    prompt: admitted.value.payload.prompt,
    ...(handleOptions.signal === undefined
      ? {}
      : { signal: handleOptions.signal }),
  })) {
    events.push(event);
    if (event.type === "token") {
      assistantTokens.push(event.text);
    }

    if (
      handleOptions.resumeFromSequence === undefined ||
      event.sequence > handleOptions.resumeFromSequence
    ) {
      yield event;
    }
  }

  historyByRequestId.set(admitted.value.requestId, events);
  const persisted = await persistSession(
    admitted.value.sessionId as SessionId,
    admitted.value.payload.prompt,
    assistantTokens.join(""),
    admitted.value.policyDigest,
    options,
  );
  if (!persisted.ok) {
    yield failureEvent(
      admitted.value.requestId,
      publicError(MeshErrorCode.Conflict, "session persistence failed"),
    );
    return;
  }

  const lastEvent = events.at(-1);
  if (lastEvent?.type === "failed") {
    return;
  }

  yield await issueCheckpoint(
    admitted.value.requestId,
    (lastEvent?.sequence ?? 0) + 1,
    persisted.value,
    options,
    checkpointsBySessionId,
    consumedBySessionId,
  );
}

function rememberConsumed(
  consumedBySessionId: Map<string, ConsumedMessage[]>,
  envelope: Envelope,
): void {
  const consumed = consumedBySessionId.get(envelope.sessionId) ?? [];
  consumed.push({
    sender: envelope.sender,
    messageId: envelope.messageId,
    expiresAtMs: envelope.expiresAtMs,
  });
  consumedBySessionId.set(envelope.sessionId, consumed);
}

async function* forwardEnvelope(
  envelope: Envelope,
  handleOptions: HandleOptions,
  baseUrl: string,
  dial: (baseUrl: string) => Promise<PeerConnection>,
  requestId: string,
): AsyncIterable<ExecutionEvent> {
  let connection: PeerConnection;
  try {
    connection = await dial(baseUrl);
  } catch {
    yield peerUnavailableEvent(requestId);
    return;
  }

  try {
    yield* connection.execute(envelope, handleOptions);
  } catch {
    yield peerUnavailableEvent(requestId);
  } finally {
    await connection.close().catch(() => {});
  }
}

function peerUnavailableEvent(requestId: string): ExecutionEvent {
  return failureEvent(
    requestId,
    publicError(MeshErrorCode.ExecutorUnavailable, "peer unavailable"),
  );
}

async function persistSession(
  sessionId: SessionId,
  prompt: string,
  assistantText: string,
  policyDigest: string,
  options: InProcessNodeOptions,
): Promise<Result<SessionRecord, PublicMeshError>> {
  const current = await options.sessionStore.get(sessionId);
  const record = {
    sessionId,
    version: (current?.version ?? 0) + 1,
    policyDigest,
    recentMessages: [
      ...(current?.recentMessages ?? []),
      { role: "user" as const, text: prompt },
      { role: "assistant" as const, text: assistantText },
    ],
    updatedAtMs: options.clock?.() ?? Date.now(),
  } satisfies SessionRecord;
  const saved = await options.sessionStore.put(record, current?.version ?? 0);

  return saved.ok ? ok(record) : saved;
}

async function issueCheckpoint(
  requestId: string,
  sequence: number,
  record: SessionRecord,
  options: InProcessNodeOptions,
  checkpointsBySessionId: Map<string, SessionCheckpoint>,
  consumedBySessionId: Map<string, ConsumedMessage[]>,
): Promise<ExecutionEvent> {
  // Expired ids are rejected by admission anyway, so dropping them keeps the
  // travelling replay memory bounded for long-lived sessions.
  const now = options.clock?.() ?? Date.now();
  const consumedMessages = (
    consumedBySessionId.get(record.sessionId) ?? []
  ).filter((consumed) => consumed.expiresAtMs >= now);

  const checkpoint = await signCheckpoint(options.identity, {
    protocol: MESH_PROTOCOL,
    sessionId: record.sessionId,
    version: record.version,
    policyDigest: record.policyDigest,
    recentMessages: [...record.recentMessages],
    consumedMessages,
    updatedAtMs: record.updatedAtMs,
    issuerNodeId: await options.identity.getNodeId(),
    issuerPublicKey: bytesToHex(await options.identity.getPublicKey()),
  });
  checkpointsBySessionId.set(record.sessionId, checkpoint);

  return {
    requestId,
    sequence,
    type: "checkpoint",
    checkpointDigest: await computeCheckpointDigest(
      buildSignableCheckpoint(checkpoint),
    ),
    createdAtMs: record.updatedAtMs,
  };
}

async function rehydrateCheckpoint(
  candidate: SessionCheckpoint,
  options: InProcessNodeOptions,
  checkpointsBySessionId: Map<string, SessionCheckpoint>,
  consumedBySessionId: Map<string, ConsumedMessage[]>,
): Promise<Result<void, PublicMeshError>> {
  const parsed = SessionCheckpointSchema.safeParse(candidate);
  if (!parsed.success) {
    return err(publicError(MeshErrorCode.SchemaInvalid, "invalid checkpoint"));
  }

  const checkpoint = parsed.data;
  const verified = await verifyCheckpoint(options.identity, checkpoint);
  if (!verified) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "invalid checkpoint signature"),
    );
  }

  const allowedIssuers = options.allowedCheckpointIssuers ?? [];
  if (allowedIssuers.length > 0 && !allowedIssuers.includes(checkpoint.issuerNodeId)) {
    return err(
      publicError(MeshErrorCode.PolicyDeny, "checkpoint issuer not allowed"),
    );
  }

  const sessionId = checkpoint.sessionId as SessionId;
  const current = await options.sessionStore.get(sessionId);
  if (current !== null && current.policyDigest !== checkpoint.policyDigest) {
    return err(
      publicError(MeshErrorCode.PolicyDeny, "checkpoint policy digest mismatch"),
    );
  }

  // A checkpoint that is not newer than local state would roll the session
  // back, so accept it as a no-op instead.
  if (current !== null && current.version >= checkpoint.version) {
    return ok(undefined);
  }

  const saved = await options.sessionStore.put(
    {
      sessionId,
      version: checkpoint.version,
      policyDigest: checkpoint.policyDigest,
      recentMessages: checkpoint.recentMessages,
      updatedAtMs: checkpoint.updatedAtMs,
    },
    current?.version ?? 0,
  );
  if (!saved.ok) {
    return saved;
  }

  // Adopt the issuer's replay memory, so envelopes already acknowledged on the
  // dead node are refused here instead of being executed a second time.
  for (const consumed of checkpoint.consumedMessages) {
    await options.replayMemory.remember(
      consumed.sender,
      consumed.messageId,
      consumed.expiresAtMs,
    );
  }
  consumedBySessionId.set(sessionId, [...checkpoint.consumedMessages]);

  checkpointsBySessionId.set(sessionId, checkpoint);
  return ok(undefined);
}

function failureEvent(
  requestId: string,
  error: PublicMeshError,
): ExecutionEvent {
  return {
    requestId,
    sequence: 0,
    type: "failed",
    error,
  };
}

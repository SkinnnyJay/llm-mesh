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
import { createSilentLogger, type MeshLogger } from "@mesh/logging";
import { getMeshTracer } from "@mesh/observability";
import type { SessionRecord, SessionStore } from "@mesh/sessions";
import {
  MESH_PROTOCOL,
  SignableCheckpointSchema,
  SessionCheckpointSchema,
  buildSignableCheckpoint,
  computeCheckpointDigest,
  effectiveDataPolicy,
  transcriptContainsSecretLike,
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
import { selectPeers, type PeerRef } from "./placement.js";
import type { ReplayMemory } from "./replay-memory.js";

export interface InProcessNodeOptions {
  identity: IdentityProvider;
  executor: Executor;
  replayMemory: ReplayMemory;
  sessionStore: SessionStore;
  clock?: () => number;
  peers?: readonly PeerRef[];
  dial?: (baseUrl: string) => Promise<PeerConnection>;
  /**
   * Optional preflight check called before dialing each candidate peer.
   * Return false (or throw) to skip that peer without attempting a dial.
   * node-core is fetch-free; callers inject this from their runtime.
   */
  probe?: (baseUrl: string) => Promise<boolean>;
  /**
   * Reads a peer's signed checkpoint after it streamed for this node, so a
   * forwarding node can hand the transcript to the next peer it picks.
   */
  fetchPeerCheckpoint?: (
    baseUrl: string,
    sessionId: string,
  ) => Promise<SessionCheckpoint | null>;
  /** Installs a cached checkpoint on a peer before forwarding work to it. */
  pushPeerCheckpoint?: (
    baseUrl: string,
    checkpoint: SessionCheckpoint,
  ) => Promise<Result<void, PublicMeshError>>;
  /** When non-empty, only these node ids may hand this node a checkpoint. */
  allowedCheckpointIssuers?: readonly string[];
  /**
   * When true, the configured executor has tool-executing capability (file
   * I/O, shell commands). Requests from senders other than the local node are
   * denied with PolicyDeny unless `allowCliAgentPublic` is also set.
   * Gate exists to enforce "policy before plaintext" for high-blast-radius
   * executors (invariant 5).
   */
  toolExecutingExecutor?: boolean;
  /**
   * Escape hatch: allow non-local senders to use a tool-executing executor.
   * Only meaningful when `toolExecutingExecutor` is true. Must be enabled
   * deliberately by the operator via --allow-cli-agent-public; the CLI also
   * refuses non-loopback binds without this flag so the default is safe.
   */
  allowCliAgentPublic?: boolean;
  /**
   * How many requests keep their event history for resume. That history holds
   * token text, so the cache is bounded FIFO instead of growing with traffic
   * for the lifetime of the process. Defaults to 256.
   */
  maxCachedRequests?: number;
  /**
   * How many sessions keep checkpoint / preference / consumed-id maps. Session
   * ids are content-free, but unbounded maps still grow for the life of the
   * process. Defaults to 1024 (FIFO).
   */
  maxCachedSessions?: number;
  /**
   * Content-free operational log. Defaults to a sink that discards everything,
   * so nothing is written unless the host process opts in.
   */
  logger?: MeshLogger;
}

const DEFAULT_MAX_CACHED_REQUESTS = 256;
const DEFAULT_MAX_CACHED_SESSIONS = 1024;
const MAX_SESSION_HISTORY_MESSAGES = 64;
const MAX_SESSION_HISTORY_BYTES = 256 * 1024;
const MAX_CONSUMED_MESSAGES_PER_SESSION = 64;
const MAX_EXECUTION_OUTPUT_BYTES = 128 * 1024;
const MAX_EXECUTION_EVENTS = 8_192;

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
  const preferredPeerBySessionId = new Map<string, string>();
  /** Sessions whose transcript must never be pushed to a public peer. */
  const ownedHandOverBySessionId = new Map<string, true>();
  const maxCachedSessions = options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS;

  return {
    handle(envelope, handleOptions = {}) {
      return handleEnvelope(
        envelope,
        handleOptions,
        options,
        historyByRequestId,
        checkpointsBySessionId,
        consumedBySessionId,
        preferredPeerBySessionId,
        ownedHandOverBySessionId,
        maxCachedSessions,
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
        ownedHandOverBySessionId,
        maxCachedSessions,
      );
    },
  };
}

function loggerFor(options: InProcessNodeOptions): MeshLogger {
  return options.logger ?? createSilentLogger();
}

function isResumeWithCache(
  resumeFromSequence: number | undefined,
  requestId: string,
  historyByRequestId: Map<string, readonly ExecutionEvent[]>,
): boolean {
  return resumeFromSequence !== undefined && historyByRequestId.has(requestId);
}

function trimFifoMap<V>(map: Map<string, V>, maxSize: number): void {
  for (const oldest of map.keys()) {
    if (map.size <= maxSize) break;
    map.delete(oldest);
  }
}

async function* handleEnvelope(
  envelope: Envelope,
  handleOptions: HandleOptions,
  options: InProcessNodeOptions,
  historyByRequestId: Map<string, readonly ExecutionEvent[]>,
  checkpointsBySessionId: Map<string, SessionCheckpoint>,
  consumedBySessionId: Map<string, ConsumedMessage[]>,
  preferredPeerBySessionId: Map<string, string>,
  ownedHandOverBySessionId: Map<string, true>,
  maxCachedSessions: number,
): AsyncIterable<ExecutionEvent> {
  const skipReplay = isResumeWithCache(
    handleOptions.resumeFromSequence,
    envelope.requestId as string,
    historyByRequestId,
  );

  const log = loggerFor(options);
  const admitted = await admitEnvelope(envelope, {
    identity: options.identity,
    replayMemory: options.replayMemory,
    skipReplay,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  if (!admitted.ok) {
    log.warn({
      event: "request.denied",
      requestId: envelope.requestId,
      errorCode: admitted.error.code,
      message: admitted.error.message,
    });
    yield failureEvent(envelope.requestId, admitted.error);
    return;
  }

  log.info({
    event: "request.admitted",
    requestId: admitted.value.requestId,
    sessionId: admitted.value.sessionId,
    sender: admitted.value.sender,
    policyDigest: admitted.value.policyDigest,
  });

  const admitSpan = getMeshTracer("mesh-node").startSpan("mesh.request.admit", {
    requestId: admitted.value.requestId as string,
    sessionId: admitted.value.sessionId as string,
  });
  admitSpan.end();

  // D0 tool-executing gate: only the local node (or an explicit operator
  // override) may use an executor that has file/shell access. Checked after
  // signature verification so the sender is cryptographically confirmed.
  if (options.toolExecutingExecutor && !options.allowCliAgentPublic) {
    const localNodeId = await options.identity.getNodeId();
    if (admitted.value.sender !== localNodeId) {
      log.warn({
        event: "request.denied",
        requestId: envelope.requestId,
        errorCode: MeshErrorCode.PolicyDeny,
        message: "tool-executing executor requires owned caller",
      });
      yield failureEvent(
        envelope.requestId,
        publicError(MeshErrorCode.PolicyDeny, "tool-executing executor requires owned caller"),
      );
      return;
    }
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
    options.clock?.() ?? Date.now(),
  );
  rememberConsumed(
    consumedBySessionId,
    admitted.value,
    options.clock?.() ?? Date.now(),
  );
  trimFifoMap(consumedBySessionId, maxCachedSessions);

  const peers = options.peers ?? [];
  const policy = admitted.value.payload.policy;
  const prompt = admitted.value.payload.prompt;
  const effectivePolicy = effectiveDataPolicy(policy, prompt);
  const sessionId = admitted.value.sessionId as string;
  if (effectivePolicy.sensitivity === "private") {
    ownedHandOverBySessionId.set(sessionId, true);
    trimFifoMap(ownedHandOverBySessionId, maxCachedSessions);
  }

  if (!policy.localOnly) {
    const eligible = selectPeers({ peers, policy: effectivePolicy });
    if (eligible.length > 0) {
      const preferred = preferredPeerBySessionId.get(sessionId);
      if (preferred !== undefined) {
        const preferredIdx = eligible.findIndex((p) => p.baseUrl === preferred);
        if (preferredIdx > 0) {
          eligible.unshift(...eligible.splice(preferredIdx, 1));
        }
      }
      const hadPublicLeftovers =
        effectivePolicy.sensitivity === "private" &&
        peers.some((peer) => (peer.trustProfile ?? "owned") === "public");
      yield* forwardToEligiblePeers({
        envelope,
        handleOptions,
        peers: eligible,
        node: options,
        requestId: admitted.value.requestId,
        sessionId,
        preferredPeerBySessionId,
        checkpointsBySessionId,
        ownedHandOverBySessionId,
        maxCachedSessions,
        hadPublicLeftovers,
      });
      return;
    }
    if (peers.length > 0) {
      const denial = publicError(
        MeshErrorCode.PolicyDeny,
        "no owned peer for private work",
      );
      log.warn({
        event: "request.denied",
        requestId: admitted.value.requestId,
        sessionId,
        errorCode: denial.code,
        message: denial.message,
      });
      yield failureEvent(admitted.value.requestId, denial);
      return;
    }
  }

  preferredPeerBySessionId.delete(sessionId);

  // Continuation is re-sent chat history, not migrated executor state: whatever
  // this node holds for the session — its own turns, or a rehydrated peer's
  // checkpoint — is what the model gets as context (ADR 0001 §5).
  const current = await options.sessionStore.get(
    admitted.value.sessionId as SessionId,
  );
  const history = current?.recentMessages ?? [];

  const events: ExecutionEvent[] = [];
  const assistantTokens: string[] = [];
  const outputController = new AbortController();
  const executionSignal =
    handleOptions.signal === undefined
      ? outputController.signal
      : AbortSignal.any([handleOptions.signal, outputController.signal]);
  let outputBytes = 0;
  for await (const event of options.executor.execute({
    requestId: admitted.value.requestId as RequestId,
    prompt: admitted.value.payload.prompt,
    ...(history.length === 0 ? {} : { history }),
    signal: executionSignal,
  })) {
    if (events.length >= MAX_EXECUTION_EVENTS) {
      outputController.abort();
      yield failureEvent(
        admitted.value.requestId,
        publicError(MeshErrorCode.ResourceExceeded, "executor response exceeded event budget"),
        (events.at(-1)?.sequence ?? -1) + 1,
      );
      return;
    }
    if (event.type === "token") {
      outputBytes += new TextEncoder().encode(event.text).byteLength;
      if (outputBytes > MAX_EXECUTION_OUTPUT_BYTES) {
        outputController.abort();
        yield failureEvent(
          admitted.value.requestId,
          publicError(MeshErrorCode.ResourceExceeded, "executor response exceeded byte budget"),
          (events.at(-1)?.sequence ?? -1) + 1,
        );
        return;
      }
    }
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

  rememberHistory(
    historyByRequestId,
    admitted.value.requestId,
    events,
    options.maxCachedRequests ?? DEFAULT_MAX_CACHED_REQUESTS,
  );
  const persisted = await persistSession(
    admitted.value.sessionId as SessionId,
    current,
    admitted.value.payload.prompt,
    assistantTokens.join(""),
    admitted.value.policyDigest,
    policy.sensitivity === "private",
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
    maxCachedSessions,
  );
}

/**
 * Keeps this request's events for a later resume and drops the oldest entries
 * once the bound is reached, so a long-lived node does not accumulate token
 * text in proportion to the traffic it has served.
 */
function rememberHistory(
  historyByRequestId: Map<string, readonly ExecutionEvent[]>,
  requestId: string,
  events: readonly ExecutionEvent[],
  maxCachedRequests: number,
): void {
  historyByRequestId.set(requestId, events);
  for (const oldest of historyByRequestId.keys()) {
    if (historyByRequestId.size <= maxCachedRequests) break;
    historyByRequestId.delete(oldest);
  }
}

function rememberConsumed(
  consumedBySessionId: Map<string, ConsumedMessage[]>,
  envelope: Envelope,
  now: number,
): void {
  const consumed = (consumedBySessionId.get(envelope.sessionId) ?? []).filter(
    (entry) => entry.expiresAtMs >= now,
  );
  consumed.push({
    sender: envelope.sender,
    messageId: envelope.messageId,
    expiresAtMs: envelope.expiresAtMs,
  });
  while (consumed.length > MAX_CONSUMED_MESSAGES_PER_SESSION) {
    consumed.shift();
  }
  consumedBySessionId.set(envelope.sessionId, consumed);
}

interface ForwardContext {
  envelope: Envelope;
  handleOptions: HandleOptions;
  peers: readonly PeerRef[];
  node: InProcessNodeOptions;
  requestId: string;
  sessionId: string;
  preferredPeerBySessionId: Map<string, string>;
  checkpointsBySessionId: Map<string, SessionCheckpoint>;
  ownedHandOverBySessionId: Map<string, true>;
  maxCachedSessions: number;
  hadPublicLeftovers: boolean;
}

/**
 * Tries each eligible peer in order. On dial failure, moves to the next.
 * Once a connection is established, mid-stream failure yields
 * EXECUTOR_UNAVAILABLE without falling over to a further peer (documented).
 * If every peer fails to dial, yields EXECUTOR_UNAVAILABLE, or POLICY_DENY when
 * private work exhausted only owned peers but public peers remain configured.
 * On clean stream completion, records the successful peer as preferred for
 * the session so subsequent requests are routed there first, and caches that
 * peer's checkpoint so the next peer can continue the same transcript.
 */
async function* forwardToEligiblePeers(
  context: ForwardContext,
): AsyncIterable<ExecutionEvent> {
  const { envelope, handleOptions, node, requestId, sessionId } = context;
  const log = loggerFor(node);

  for (const peer of context.peers) {
    if (node.probe !== undefined) {
      const alive = await node.probe(peer.baseUrl).catch(() => false);
      if (!alive) {
        log.debug({
          event: "peer.skip",
          requestId,
          sessionId,
          peer: peer.baseUrl,
          reason: "health probe failed",
        });
        continue;
      }
    }

    if (!(await handOverCheckpoint(peer, context))) {
      log.debug({
        event: "peer.skip",
        requestId,
        sessionId,
        peer: peer.baseUrl,
        reason: "checkpoint handover refused",
      });
      continue;
    }

    let connection: PeerConnection;
    try {
      connection = await node.dial!(peer.baseUrl);
    } catch {
      log.warn({
        event: "peer.unavailable",
        requestId,
        sessionId,
        peer: peer.baseUrl,
        reason: "dial failed",
      });
      continue;
    }

    log.info({
      event: "peer.forward",
      requestId,
      sessionId,
      peer: peer.baseUrl,
      trustProfile: peer.trustProfile ?? "owned",
    });

    const forwardSpan = getMeshTracer("mesh-node").startSpan("mesh.peer.forward", {
      requestId,
      peer: peer.baseUrl,
    });

    let streamSucceeded = false;
    try {
      yield* connection.execute(envelope, handleOptions);
      streamSucceeded = true;
    } catch {
      forwardSpan.setError("EXECUTOR_UNAVAILABLE");
      log.warn({
        event: "peer.unavailable",
        requestId,
        sessionId,
        peer: peer.baseUrl,
        reason: "stream failed mid-flight",
      });
      yield peerUnavailableEvent(requestId);
    } finally {
      forwardSpan.end();
      await connection.close().catch(() => {});
    }
    if (streamSucceeded) {
      context.preferredPeerBySessionId.set(sessionId, peer.baseUrl);
      trimFifoMap(context.preferredPeerBySessionId, context.maxCachedSessions);
      await cachePeerCheckpoint(peer.baseUrl, context);
    }
    return;
  }

  if (context.hadPublicLeftovers) {
    const denial = publicError(
      MeshErrorCode.PolicyDeny,
      "no owned peer for private work",
    );
    log.warn({
      event: "request.denied",
      requestId,
      sessionId,
      errorCode: denial.code,
      message: denial.message,
    });
    yield failureEvent(requestId, denial);
    return;
  }

  log.warn({
    event: "peer.unavailable",
    requestId,
    sessionId,
    reason: "every eligible peer was exhausted",
  });
  yield peerUnavailableEvent(requestId);
}

/**
 * Gives the peer the transcript the previous worker produced, so failing over
 * continues the session instead of starting an empty one. Returns false when
 * the peer refused or is unreachable, which retires it for this turn.
 *
 * Public peers never receive a transcript that was produced under private
 * effective sensitivity or that contains secret-like user turns — even when
 * this turn's signed policy would admit them for the new prompt alone.
 */
async function handOverCheckpoint(
  peer: PeerRef,
  context: ForwardContext,
): Promise<boolean> {
  const push = context.node.pushPeerCheckpoint;
  const cached = context.checkpointsBySessionId.get(context.sessionId);
  if (push === undefined || cached === undefined) return true;

  // The peer that issued the cached checkpoint already holds it.
  if (context.preferredPeerBySessionId.get(context.sessionId) === peer.baseUrl) {
    return true;
  }

  if (
    requiresOwnedHandOver(context, cached) &&
    (peer.trustProfile ?? "owned") === "public"
  ) {
    return true;
  }

  try {
    const pushed = await push(peer.baseUrl, cached);
    if (pushed.ok) {
      loggerFor(context.node).info({
        event: "checkpoint.handover",
        sessionId: context.sessionId,
        peer: peer.baseUrl,
        version: cached.version,
        issuerNodeId: cached.issuerNodeId,
      });
    }
    return pushed.ok;
  } catch {
    return false;
  }
}

function requiresOwnedHandOver(
  context: ForwardContext,
  cached: SessionCheckpoint,
): boolean {
  if (context.ownedHandOverBySessionId.has(context.sessionId)) return true;
  return transcriptContainsSecretLike(cached.recentMessages);
}

/** Keeps the worker's signed checkpoint so this node can pass it on. */
async function cachePeerCheckpoint(
  baseUrl: string,
  context: ForwardContext,
): Promise<void> {
  const fetchPeerCheckpoint = context.node.fetchPeerCheckpoint;
  if (fetchPeerCheckpoint === undefined) return;

  const checkpoint = await fetchPeerCheckpoint(baseUrl, context.sessionId).catch(
    () => null,
  );
  if (checkpoint === null) return;
  if (!(await verifyCheckpoint(context.node.identity, checkpoint))) return;

  context.checkpointsBySessionId.set(context.sessionId, checkpoint);
  trimFifoMap(context.checkpointsBySessionId, context.maxCachedSessions);
  if (transcriptContainsSecretLike(checkpoint.recentMessages)) {
    context.ownedHandOverBySessionId.set(context.sessionId, true);
    trimFifoMap(context.ownedHandOverBySessionId, context.maxCachedSessions);
  }
  loggerFor(context.node).info({
    event: "checkpoint.cached",
    sessionId: context.sessionId,
    peer: baseUrl,
    version: checkpoint.version,
    issuerNodeId: checkpoint.issuerNodeId,
  });
}

function peerUnavailableEvent(requestId: string): ExecutionEvent {
  return failureEvent(
    requestId,
    publicError(MeshErrorCode.ExecutorUnavailable, "peer unavailable"),
  );
}

/**
 * A session's digest only ever tightens. A turn signed `sensitivity: private`
 * writes its own digest; a later normal turn leaves the stricter one in place.
 * Otherwise a session opened private and continued as normal would become a
 * normal session on disk, and its own private checkpoint would come back as a
 * digest mismatch. Placement still uses each turn's effective policy.
 */
function sessionPolicyDigest(
  current: SessionRecord | null,
  turnDigest: string,
  turnIsPrivate: boolean,
): string {
  if (current === null || turnIsPrivate) return turnDigest;
  return current.policyDigest;
}

async function persistSession(
  sessionId: SessionId,
  current: SessionRecord | null,
  prompt: string,
  assistantText: string,
  policyDigest: string,
  turnIsPrivate: boolean,
  options: InProcessNodeOptions,
): Promise<Result<SessionRecord, PublicMeshError>> {
  const record = {
    sessionId,
    version: (current?.version ?? 0) + 1,
    policyDigest: sessionPolicyDigest(current, policyDigest, turnIsPrivate),
    recentMessages: trimRecentMessages([
      ...(current?.recentMessages ?? []),
      { role: "user" as const, text: prompt },
      { role: "assistant" as const, text: assistantText },
    ]),
    updatedAtMs: options.clock?.() ?? Date.now(),
  } satisfies SessionRecord;
  const saved = await options.sessionStore.put(record, current?.version ?? 0);

  return saved.ok ? ok(record) : saved;
}

function trimRecentMessages(
  messages: readonly { role: "user" | "assistant"; text: string }[],
): { role: "user" | "assistant"; text: string }[] {
  const retained = [...messages];
  let byteLength = retained.reduce(
    (total, message) => total + new TextEncoder().encode(message.text).byteLength,
    0,
  );

  while (
    retained.length > MAX_SESSION_HISTORY_MESSAGES ||
    byteLength > MAX_SESSION_HISTORY_BYTES
  ) {
    const removed = retained.shift();
    if (removed === undefined) break;
    byteLength -= new TextEncoder().encode(removed.text).byteLength;
  }

  return retained;
}

async function issueCheckpoint(
  requestId: string,
  sequence: number,
  record: SessionRecord,
  options: InProcessNodeOptions,
  checkpointsBySessionId: Map<string, SessionCheckpoint>,
  consumedBySessionId: Map<string, ConsumedMessage[]>,
  maxCachedSessions: number,
): Promise<ExecutionEvent> {
  // Expired ids are rejected by admission anyway, so dropping them keeps the
  // travelling replay memory bounded for long-lived sessions.
  const now = options.clock?.() ?? Date.now();
  const consumedMessages = (
    consumedBySessionId.get(record.sessionId) ?? []
  ).filter((consumed) => consumed.expiresAtMs >= now);

  let checkpointInput = {
    protocol: MESH_PROTOCOL,
    sessionId: record.sessionId,
    version: record.version,
    policyDigest: record.policyDigest,
    recentMessages: [...record.recentMessages],
    consumedMessages,
    updatedAtMs: record.updatedAtMs,
    issuerNodeId: await options.identity.getNodeId(),
    issuerPublicKey: bytesToHex(await options.identity.getPublicKey()),
  };

  while (
    !SignableCheckpointSchema.safeParse(checkpointInput).success &&
    checkpointInput.consumedMessages.length > 0
  ) {
    checkpointInput = {
      ...checkpointInput,
      consumedMessages: checkpointInput.consumedMessages.slice(1),
    };
  }

  const checkpoint = await signCheckpoint(
    options.identity,
    SignableCheckpointSchema.parse(checkpointInput),
  );
  checkpointsBySessionId.set(record.sessionId, checkpoint);
  trimFifoMap(checkpointsBySessionId, maxCachedSessions);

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
  ownedHandOverBySessionId: Map<string, true>,
  maxCachedSessions: number,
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
      options.clock?.() ?? Date.now(),
    );
  }
  consumedBySessionId.set(sessionId, [...checkpoint.consumedMessages]);
  trimFifoMap(consumedBySessionId, maxCachedSessions);

  checkpointsBySessionId.set(sessionId, checkpoint);
  trimFifoMap(checkpointsBySessionId, maxCachedSessions);
  if (transcriptContainsSecretLike(checkpoint.recentMessages)) {
    ownedHandOverBySessionId.set(sessionId, true);
    trimFifoMap(ownedHandOverBySessionId, maxCachedSessions);
  }
  loggerFor(options).info({
    event: "checkpoint.rehydrated",
    sessionId,
    version: checkpoint.version,
    issuerNodeId: checkpoint.issuerNodeId,
  });
  return ok(undefined);
}

function failureEvent(
  requestId: string,
  error: PublicMeshError,
  sequence = 0,
): ExecutionEvent {
  return {
    requestId,
    sequence,
    type: "failed",
    error,
  };
}

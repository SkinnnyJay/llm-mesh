import { resolveExecutors } from "./executors.js";
import { handleEnvelope } from "./handle-envelope.js";
import { loggerFor } from "./logger.js";
import type { NodeRuntime } from "./node-runtime.js";
import { createPeerExecutorLookup } from "./peer-probe.js";
import { createSenderRateLimiter } from "./rate-limit.js";
import { rehydrateCheckpoint } from "./session-checkpoints.js";
import {
  DEFAULT_MAX_CACHED_SESSIONS,
  DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER,
  type InProcessNode,
  type InProcessNodeOptions,
} from "./types.js";

export {
  FAILED_PEER_PROBE_TTL_MS,
  MAX_CACHED_PEER_PROBES,
  PEER_PROBE_TIMEOUT_MS,
  PEER_PROBE_TTL_MS,
} from "./peer-probe.js";

function createRuntime(options: InProcessNodeOptions): NodeRuntime {
  if (options.peers !== undefined && options.peers.length > 0 && options.dial === undefined) {
    throw new TypeError("mesh node: peers configured without a dial function");
  }

  const executors = resolveExecutors(options);

  if (
    options.trustedGrantRoots !== undefined &&
    options.trustedGrantRoots.length > 0 &&
    options.executorKind === undefined &&
    options.executors === undefined
  ) {
    throw new TypeError("mesh node: trustedGrantRoots configured without an executorKind");
  }

  return {
    options,
    log: loggerFor(options),
    historyByRequestId: new Map(),
    sessions: new Map(),
    inFlightBySender: new Map(),
    rateLimiter: createSenderRateLimiter(
      options.maxRequestsPerMinutePerSender ?? DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER,
    ),
    maxCachedSessions: options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS,
    executors,
    knownExecutors: createPeerExecutorLookup(options),
  };
}

export function createInProcessNode(options: InProcessNodeOptions): InProcessNode {
  const runtime = createRuntime(options);
  const { sessions, maxCachedSessions } = runtime;

  return {
    handle(envelope, handleOptions = {}) {
      return handleEnvelope(runtime, envelope, handleOptions);
    },
    exportCheckpoint(sessionId) {
      const session = sessions.get(sessionId);
      if (session === undefined) return null;
      // A transcript a public peer authored is not this node's to vouch for.
      // Serving it would let a client carry it to an owned fallback and install
      // it there, which is the hand-over rule this node just refused to break.
      if (session.publicOriginCheckpoint) return null;
      return session.checkpoint ?? null;
    },
    rehydrateCheckpoint(checkpoint, proof, grant) {
      return rehydrateCheckpoint(checkpoint, options, sessions, maxCachedSessions, proof, grant);
    },
  };
}

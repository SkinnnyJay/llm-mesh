/** Options, bounds, and handles that make up the in-process node port. */
import type { SessionId } from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import type { MeshLogger } from "@mesh/logging";
import type { SessionStore } from "@mesh/sessions";
import type {
  CheckpointPushProof,
  SignedGrant,
  Envelope,
  ExecutionEvent,
  PeerConnection,
  SessionCheckpoint,
} from "@mesh/protocol";
import type { PublicMeshError, Result } from "@mesh/domain";
import type { InteractionRecord } from "@mesh/metrics";
import type { Executor } from "./executor.js";
import type { PeerRef } from "./placement.js";
import type { ReplayMemory } from "./replay-memory.js";

export interface InProcessNodeOptions {
  identity: IdentityProvider;
  /**
   * The single executor this node runs. Mutually exclusive with `executors`,
   * and kept because one executor is the ordinary case and does not deserve a
   * list.
   */
  executor?: Executor;
  /**
   * Several executors, when a node offers more than one (ADR 0019). The first
   * entry that is not tool-executing is the default; a request naming a kind
   * gets that kind or a refusal, never a substitute.
   */
  executors?: readonly NodeExecutor[];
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
  /**
   * Asks a peer which executor kinds it runs, so placement can prefer one that
   * serves the requested kind (ADR 0019). Omitted leaves every peer unprobed,
   * which is how a node behaved before executors could be named.
   */
  peerExecutors?: (baseUrl: string) => Promise<readonly string[] | undefined>;
  /** Installs a cached checkpoint on a peer before forwarding work to it. */
  pushPeerCheckpoint?: (
    baseUrl: string,
    checkpoint: SessionCheckpoint,
    proof?: CheckpointPushProof,
    grant?: SignedGrant,
  ) => Promise<Result<void, PublicMeshError>>;
  /** When non-empty, only these node ids may hand this node a checkpoint. */
  allowedCheckpointIssuers?: readonly string[];
  /**
   * Fleet roots this node trusts, as 64-hex Ed25519 public keys. Empty means
   * grants are ignored entirely; non-empty means every sender but this node
   * must present one, and its scopes decide which executor it may reach.
   */
  trustedGrantRoots?: readonly string[];
  /**
   * This node's own capability grant, presented when it pushes a checkpoint to
   * a peer. A gateway hands on a session it did not author, so the peer
   * authorises the deliverer — which means the deliverer needs a credential of
   * its own, not the client's.
   */
  grant?: SignedGrant;
  /** Node ids refused outright, ahead of any credential (invariant 3). */
  deniedSenders?: readonly string[];
  /**
   * Refuse a checkpoint push that carries no proof of who is delivering it
   * (ADR 0017). Off by default so a mixed-version fleet keeps working; a proof
   * that *is* present is verified either way.
   */
  requireCheckpointProof?: boolean;
  /**
   * How many requests one sender may have in flight here at once. The
   * transport's own cap is per node, so without this a single authorized
   * principal can hold every slot and starve the rest of the fleet — grants
   * decide *who* may spend this node, never *how much*. Defaults to
   * {@link DEFAULT_MAX_CONCURRENT_PER_SENDER}; 0 disables the cap.
   */
  maxConcurrentPerSender?: number;
  /**
   * How many requests one sender may make per minute. The concurrency cap
   * bounds work in flight and says nothing about volume — a sender that waits
   * for each answer never trips it, however many it sends. Defaults to
   * {@link DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER}; 0 disables the bound.
   */
  maxRequestsPerMinutePerSender?: number;
  /**
   * Which executor this node actually runs. Required once `trustedGrantRoots`
   * is non-empty, because a grant's scopes name executor kinds and a node that
   * cannot say what it runs cannot enforce them.
   */
  executorKind?: string;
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
  /**
   * Called once per request, after its stream ends, with a content-free
   * record of what happened: ids, counts, times, placement and reason codes.
   * The admin console's metrics are built from these. Omitted, nothing is
   * recorded and requests pay nothing for it.
   */
  onInteraction?: (record: InteractionRecord) => void;
}

export const DEFAULT_MAX_CACHED_REQUESTS = 256;
/**
 * A quarter of the HTTP transport's 32-slot default: enough that one client
 * streaming a handful of turns is never throttled, low enough that one
 * principal cannot occupy the node.
 */
export const DEFAULT_MAX_CONCURRENT_PER_SENDER = 8;

/**
 * Generous on purpose: a person chatting sends a handful of turns a minute, so
 * the default has to be invisible to them while still bounding a flood. An
 * operator running a busier client lowers or lifts it deliberately.
 */
export const DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER = 120;

/** One executor a node offers, and what the node knows about it. */
export interface NodeExecutor {
  /** Wire name a request may ask for: `fake`, `ollama`, `cli-agent`. */
  kind: string;
  executor: Executor;
  /**
   * Can invoke tools — file I/O, shell. Never the default, and reachable only
   * when a request names it, so shell access is always deliberate.
   */
  toolExecuting?: boolean;
}

export const DEFAULT_MAX_CACHED_SESSIONS = 1024;
export const MAX_SESSION_HISTORY_MESSAGES = 64;
export const MAX_SESSION_HISTORY_BYTES = 256 * 1024;
export const MAX_CONSUMED_MESSAGES_PER_SESSION = 64;
export const MAX_EXECUTION_OUTPUT_BYTES = 128 * 1024;
export const MAX_EXECUTION_EVENTS = 8_192;

export interface HandleOptions {
  resumeFromSequence?: number;
  signal?: AbortSignal;
}

/** The limits an operator can change on a running node, without a restart. */
export interface NodeLimits {
  /** 0 disables the cap. */
  maxConcurrentPerSender: number;
  /** 0 disables the bound. */
  maxRequestsPerMinutePerSender: number;
  deniedSenders: readonly string[];
}

/** What the node is holding right now, for the admin console's memory panel. */
export interface NodeStats {
  cachedSessions: number;
  cachedRequests: number;
  inFlight: number;
  sendersInFlight: number;
}

export interface InProcessNode {
  limits(): NodeLimits;
  /**
   * Replaces the given limits from the next request on. A request already in
   * flight keeps the limits it was admitted under.
   */
  setLimits(next: Partial<NodeLimits>): NodeLimits;
  stats(): NodeStats;
  handle(
    envelope: Envelope,
    options?: HandleOptions,
  ): AsyncIterable<ExecutionEvent>;
  /** Last signed checkpoint this node produced or accepted for the session. */
  exportCheckpoint(sessionId: SessionId): SessionCheckpoint | null;
  rehydrateCheckpoint(
    checkpoint: SessionCheckpoint,
    proof?: CheckpointPushProof,
    grant?: SignedGrant,
  ): Promise<Result<void, PublicMeshError>>;
}

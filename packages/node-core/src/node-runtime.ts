import type { MeshLogger } from "@mesh/logging";
import type { ResolvedExecutors } from "./executors.js";
import type { PeerExecutorLookup } from "./peer-probe.js";
import type { SenderRateLimiter } from "./rate-limit.js";
import type { CachedRequestHistory, SessionCache } from "./session-cache.js";
import type { InProcessNodeOptions } from "./types.js";

/** What one node keeps for the life of the process, shared by every request it handles. */
export interface NodeRuntime {
  options: InProcessNodeOptions;
  log: MeshLogger;
  historyByRequestId: Map<string, CachedRequestHistory>;
  sessions: Map<string, SessionCache>;
  maxCachedSessions: number;
  inFlightBySender: Map<string, number>;
  rateLimiter: SenderRateLimiter;
  executors: ResolvedExecutors;
  knownExecutors: PeerExecutorLookup;
}

export function now(options: InProcessNodeOptions): number {
  return options.clock?.() ?? Date.now();
}

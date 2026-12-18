import { DEFAULT_TRUST_PROFILE, type ExecutionEvent, effectiveDataPolicy } from "@mesh/protocol";
import type { AdmittedEnvelope } from "./admission.js";
import { denyNoOwnedPeer, denyNoPeerRunsExecutor } from "./forward-denials.js";
import { forwardToEligiblePeers } from "./forwarding.js";
import type { NodeRuntime } from "./node-runtime.js";
import { type PeerRef, selectPeers } from "./placement.js";
import type { SessionCache } from "./session-cache.js";
import type { HandleOptions } from "./types.js";

export interface RoutedRequest {
  admitted: AdmittedEnvelope;
  handleOptions: HandleOptions;
  session: SessionCache;
}

type EffectivePolicy = ReturnType<typeof effectiveDataPolicy>;

/** Moves the peer that last served this session to the front of the queue. */
function preferPeer(eligible: PeerRef[], preferred: string | undefined): void {
  if (preferred === undefined) return;
  const preferredIdx = eligible.findIndex((p) => p.baseUrl === preferred);
  if (preferredIdx > 0) {
    eligible.unshift(...eligible.splice(preferredIdx, 1));
  }
}

async function eligiblePeers(
  runtime: NodeRuntime,
  trusted: PeerRef[],
  policy: EffectivePolicy,
  wanted: string | undefined,
): Promise<PeerRef[]> {
  if (wanted === undefined) return trusted;
  return selectPeers({
    peers: await runtime.knownExecutors(trusted, wanted),
    policy,
    executor: wanted,
  });
}

/**
 * Sends the request to a peer, or refuses it when peers are configured and none
 * may serve it. Returns false when this node should run it itself.
 */
export async function* routeToPeers(
  runtime: NodeRuntime,
  envelope: Parameters<typeof forwardToEligiblePeers>[0]["envelope"],
  request: RoutedRequest,
): AsyncGenerator<ExecutionEvent, boolean> {
  const { admitted, session, handleOptions } = request;
  const peers = runtime.options.peers ?? [];
  const effectivePolicy = effectiveDataPolicy(admitted.payload.policy, admitted.payload.prompt);
  const sessionId = admitted.sessionId as string;
  const requestId = admitted.requestId as string;
  if (effectivePolicy.sensitivity === "private") {
    session.ownedHandOverOnly = true;
  }
  if (admitted.payload.policy.localOnly) return false;

  const wanted = admitted.payload.executor;
  const trusted = selectPeers({ peers, policy: effectivePolicy });
  const eligible = await eligiblePeers(runtime, trusted, effectivePolicy, wanted);
  if (eligible.length > 0) {
    preferPeer(eligible, session.preferredPeerBaseUrl);
    const hadPublicLeftovers =
      effectivePolicy.sensitivity === "private" &&
      peers.some((peer) => (peer.trustProfile ?? DEFAULT_TRUST_PROFILE) === "public");
    yield* forwardToEligiblePeers({
      envelope,
      handleOptions,
      peers: eligible,
      node: runtime.options,
      requestId,
      sessionId,
      policyDigest: admitted.policyDigest,
      session,
      hadPublicLeftovers,
    });
    return true;
  }
  if (peers.length === 0) return false;
  if (wanted !== undefined && trusted.length > 0) {
    yield* denyNoPeerRunsExecutor(runtime.log, requestId, sessionId, wanted);
  } else {
    yield* denyNoOwnedPeer(runtime.log, requestId, sessionId);
  }
  return true;
}

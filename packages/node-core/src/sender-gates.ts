import { MeshErrorCode, type PublicMeshError, publicError } from "@mesh/domain";
import type { AdmittedEnvelope } from "./admission.js";
import { type NodeRuntime, now } from "./node-runtime.js";
import { ReplayMemoryFullError, replayFullRefusal } from "./replay-memory.js";
import { type DenialContext, DenialReason } from "./request-denial.js";
import { DEFAULT_MAX_CONCURRENT_PER_SENDER } from "./types.js";

export type SenderRefusal = { ok: false; denial: PublicMeshError; context: DenialContext };
export type SenderGate = { ok: true; inFlight: number } | SenderRefusal;

function refuse(
  admitted: AdmittedEnvelope,
  denial: PublicMeshError,
  reason: NonNullable<DenialContext["reason"]>,
): SenderRefusal {
  return {
    ok: false,
    denial,
    context: { sessionId: admitted.sessionId as string, sender: admitted.sender, reason },
  };
}

/**
 * The per-sender rate limit alone. A resume replays cached output without
 * executing or claiming a message id, so this is the only quota it can pass,
 * and it keeps an envelope's holder from pulling that output without bound.
 */
export function refuseIfRateLimited(
  runtime: NodeRuntime,
  admitted: AdmittedEnvelope,
): SenderRefusal | null {
  if (runtime.rateLimiter.admit(admitted.sender, now(runtime.options))) return null;
  const denial = publicError(MeshErrorCode.ResourceExceeded, "sender is sending too fast");
  return refuse(admitted, denial, DenialReason.RateQuota);
}

/**
 * The per-sender quotas, then the atomic replay claim. Claimed after admission,
 * so an unauthenticated flood cannot consume a sender's allowance.
 */
export async function passSenderGates(
  runtime: NodeRuntime,
  admitted: AdmittedEnvelope,
): Promise<SenderGate> {
  const { options } = runtime;
  const senderId = admitted.sender;

  const limited = refuseIfRateLimited(runtime, admitted);
  if (limited !== null) return limited;

  const perSenderCap = options.maxConcurrentPerSender ?? DEFAULT_MAX_CONCURRENT_PER_SENDER;
  const inFlight = runtime.inFlightBySender.get(senderId) ?? 0;
  if (perSenderCap > 0 && inFlight >= perSenderCap) {
    const denial = publicError(
      MeshErrorCode.ResourceExceeded,
      "sender has too many requests in flight",
    );
    return refuse(admitted, denial, DenialReason.SenderQuota);
  }
  // The early check in admission only rejects replays that are already on
  // record. Copies arriving together all pass it, so this claim decides. It
  // comes after the quota gates, so a request refused for volume has not used
  // up its message id and the sender can retry the same envelope.
  let claimed: boolean;
  try {
    claimed = await options.replayMemory.remember(
      admitted.sender,
      admitted.messageId,
      admitted.expiresAtMs,
      now(options),
    );
  } catch (error) {
    if (!(error instanceof ReplayMemoryFullError)) throw error;
    return refuse(admitted, replayFullRefusal(), DenialReason.ReplayFull);
  }
  if (!claimed) {
    const denial = publicError(MeshErrorCode.Replay, "duplicate message id");
    return refuse(admitted, denial, DenialReason.ConcurrentReplay);
  }
  return { ok: true, inFlight };
}

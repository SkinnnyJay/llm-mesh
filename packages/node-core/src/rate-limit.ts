/** Bounding how fast one sender may spend a node, as distinct from how much. */

const WINDOW_MS = 60_000;

interface Bucket {
  /** Allowance remaining, in requests. Fractional between refills. */
  tokens: number;
  lastRefillMs: number;
}

/**
 * A token bucket per sender, refilling continuously over a one-minute window.
 *
 * Continuous rather than a fixed window because a window boundary lets a sender
 * spend its whole allowance twice in quick succession — once at the end of one
 * window and again at the start of the next — which is the burst the bound
 * exists to stop.
 */
export interface SenderRateLimiter {
  /** True when the request is within the allowance, consuming one token. */
  admit(sender: string, now: number): boolean;
}

export function createSenderRateLimiter(
  perMinute: number,
  maxSenders = 4_096,
): SenderRateLimiter {
  if (!Number.isInteger(perMinute) || perMinute < 0) {
    throw new TypeError("maxRequestsPerMinutePerSender must be a non-negative integer");
  }
  const buckets = new Map<string, Bucket>();

  return {
    admit(sender, now) {
      if (perMinute === 0) return true;

      const bucket = buckets.get(sender) ?? { tokens: perMinute, lastRefillMs: now };
      const elapsed = Math.max(0, now - bucket.lastRefillMs);
      const refilled = Math.min(
        perMinute,
        bucket.tokens + (elapsed * perMinute) / WINDOW_MS,
      );

      if (refilled < 1) {
        // Record the refill even when refusing, so the next attempt is measured
        // from now rather than from the last admitted request.
        buckets.set(sender, { tokens: refilled, lastRefillMs: now });
        return false;
      }

      buckets.set(sender, { tokens: refilled - 1, lastRefillMs: now });

      // Bounded by senders seen, so a flood of distinct identities cannot grow
      // this without limit. A full bucket is indistinguishable from an absent
      // one, so dropping the oldest costs a sender nothing.
      if (buckets.size > maxSenders) {
        const oldest = buckets.keys().next();
        if (!oldest.done) buckets.delete(oldest.value);
      }
      return true;
    },
  };
}

export interface ReplayMemory {
  has(sender: string, messageId: string, now?: number): Promise<boolean>;
  /**
   * Records an id until `expiresAtMs`, extending a live entry but never
   * shortening it. Resolves `false` when a live entry already existed.
   *
   * The check and the write must be one atomic step. Copies of one envelope
   * that arrive together all pass `has` before any of them is recorded, so
   * this result, not `has`, is what decides which copy runs.
   *
   * An implementation that resolves `undefined` is treated as having
   * recorded a new id, which is how this port behaved before it reported one.
   */
  remember(
    sender: string,
    messageId: string,
    expiresAtMs: number,
    now?: number,
  ): Promise<boolean | void>;
}

const DEFAULT_MAX_REPLAY_ENTRIES = 4_096;

export function createMemoryReplayMemory(options: { maxEntries?: number } = {}): ReplayMemory {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_REPLAY_ENTRIES;
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError("maxEntries must be a positive integer");
  }
  const seen = new Map<string, number>();

  return {
    async has(sender, messageId, now = Date.now()) {
      const key = keyFor(sender, messageId);
      const expiresAtMs = seen.get(key);
      if (expiresAtMs === undefined) return false;
      if (expiresAtMs < now) {
        seen.delete(key);
        return false;
      }
      return true;
    },
    async remember(sender, messageId, expiresAtMs, now = Date.now()) {
      // No await anywhere in here: the check and the write happen in one turn
      // of the event loop, so two concurrent callers cannot both see "new".
      const key = keyFor(sender, messageId);
      const existing = seen.get(key);
      const live = existing !== undefined && existing >= now;
      for (const [other, expiry] of seen) {
        if (expiry < now) seen.delete(other);
      }
      seen.delete(key);
      seen.set(key, live ? Math.max(existing, expiresAtMs) : expiresAtMs);
      for (const oldest of seen.keys()) {
        if (seen.size <= maxEntries) break;
        seen.delete(oldest);
      }
      return !live;
    },
  };
}

function keyFor(sender: string, messageId: string): string {
  return `${sender}:${messageId}`;
}

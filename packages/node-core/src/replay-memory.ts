export interface ReplayMemory {
  has(sender: string, messageId: string, now?: number): Promise<boolean>;
  remember(
    sender: string,
    messageId: string,
    expiresAtMs: number,
    now?: number,
  ): Promise<void>;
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
      for (const [key, expiry] of seen) {
        if (expiry < now) seen.delete(key);
      }
      const key = keyFor(sender, messageId);
      seen.delete(key);
      seen.set(key, expiresAtMs);
      for (const oldest of seen.keys()) {
        if (seen.size <= maxEntries) break;
        seen.delete(oldest);
      }
    },
  };
}

function keyFor(sender: string, messageId: string): string {
  return `${sender}:${messageId}`;
}

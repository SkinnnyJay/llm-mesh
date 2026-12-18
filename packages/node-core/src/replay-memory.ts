import { MeshErrorCode, type PublicMeshError, publicError } from "@mesh/domain";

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
   * Throws `ReplayMemoryFullError` when a new id would not fit. A live entry is
   * never evicted to make room: that would let a burst of fresh envelopes
   * reopen the replay window of an earlier one.
   */
  remember(sender: string, messageId: string, expiresAtMs: number, now?: number): Promise<boolean>;
}

/** What a caller sees when the replay memory cannot take another id. */
export function replayFullRefusal(): PublicMeshError {
  return publicError(MeshErrorCode.ResourceExceeded, "node is not accepting new requests");
}

export class ReplayMemoryFullError extends Error {
  constructor() {
    super("replay memory is full of live entries");
    this.name = "ReplayMemoryFullError";
  }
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
      if (!live && seen.size >= maxEntries) throw new ReplayMemoryFullError();
      seen.set(key, live ? Math.max(existing, expiresAtMs) : expiresAtMs);
      return !live;
    },
  };
}

function keyFor(sender: string, messageId: string): string {
  return `${sender}:${messageId}`;
}

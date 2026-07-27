export interface ReplayMemory {
  has(sender: string, messageId: string): Promise<boolean>;
  remember(sender: string, messageId: string, expiresAtMs: number): Promise<void>;
}

export function createMemoryReplayMemory(): ReplayMemory {
  const seen = new Map<string, number>();

  return {
    async has(sender, messageId) {
      return seen.has(keyFor(sender, messageId));
    },
    async remember(sender, messageId, expiresAtMs) {
      seen.set(keyFor(sender, messageId), expiresAtMs);
    },
  };
}

function keyFor(sender: string, messageId: string): string {
  return `${sender}:${messageId}`;
}

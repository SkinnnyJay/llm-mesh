import type { SessionId } from "@mesh/domain";
import type { Envelope, SessionCheckpoint } from "@mesh/protocol";

export interface ClientJournalRecord {
  sessionId: SessionId;
  lastAckedSequence: number | null;
  pendingEnvelope: Envelope | null;
  pendingPrompt: string | null;
  /** Newest signed checkpoint seen for this session; the failover payload. */
  lastCheckpoint?: SessionCheckpoint | null;
}

export interface ClientJournal {
  get(sessionId: SessionId): Promise<ClientJournalRecord | null>;
  put(record: ClientJournalRecord): Promise<void>;
}

export function createMemoryClientJournal(): ClientJournal {
  const records = new Map<SessionId, ClientJournalRecord>();

  return {
    async get(sessionId) {
      const record = records.get(sessionId);
      return record === undefined ? null : structuredClone(record);
    },
    async put(record) {
      records.set(record.sessionId, structuredClone(record));
    },
  };
}

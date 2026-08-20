import type { SessionId } from "@mesh/domain";
import type { Envelope, SessionCheckpoint } from "@mesh/protocol";

export interface ClientJournalRecord {
  sessionId: SessionId;
  lastAckedSequence: number | null;
  /**
   * The in-flight request, or null once it reached a terminal event. One field
   * rather than a nullable envelope beside a nullable prompt: those two are
   * only meaningful together, and a record holding one without the other was
   * representable and meaningless.
   */
  pending: { envelope: Envelope; prompt: string } | null;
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

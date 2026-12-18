import {
  err,
  MeshErrorCode,
  ok,
  type PublicMeshError,
  publicError,
  type Result,
  type SessionId,
} from "@mesh/domain";
import type { CheckpointRole } from "@mesh/protocol";

export interface SessionRecord {
  sessionId: SessionId;
  version: number;
  policyDigest: string;
  recentMessages: readonly { role: CheckpointRole; text: string }[];
  updatedAtMs: number;
  /** The sender that opened the session. Absent on records written before owners existed. */
  ownerNodeId?: string;
}

export interface SessionStore {
  get(sessionId: SessionId): Promise<SessionRecord | null>;
  /**
   * Compare-and-set. `expectedVersion` is required, and 0 means "must not exist
   * yet" — which is what every caller already computes as
   * `current?.version ?? 0`. Making it optional would add a blind-write mode
   * whose only effect is letting a stale record overwrite a newer one.
   */
  put(record: SessionRecord, expectedVersion: number): Promise<Result<void, PublicMeshError>>;
}

export function createMemorySessionStore(): SessionStore {
  const records = new Map<SessionId, SessionRecord>();

  return {
    async get(sessionId) {
      const record = records.get(sessionId);
      return record === undefined ? null : cloneRecord(record);
    },
    async put(record, expectedVersion) {
      const currentVersion = records.get(record.sessionId)?.version ?? 0;
      if (currentVersion !== expectedVersion) {
        return err(publicError(MeshErrorCode.Conflict, "version conflict"));
      }

      records.set(record.sessionId, cloneRecord(record));
      return ok(undefined);
    },
  };
}

function cloneRecord(record: SessionRecord): SessionRecord {
  return {
    ...record,
    recentMessages: record.recentMessages.map((message) => ({ ...message })),
  };
}

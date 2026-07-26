import {
  MeshErrorCode,
  err,
  ok,
  publicError,
  type Result,
  type PublicMeshError,
  type SessionId,
} from "@mesh/domain";
import type { SessionRecord, SessionStore } from "@mesh/sessions";
import BetterSqlite3 from "better-sqlite3";
import { Kysely, SqliteDialect } from "kysely";

interface SessionsTable {
  session_id: string;
  version: number;
  policy_digest: string;
  recent_messages: string;
  updated_at_ms: number;
}

interface DB {
  sessions: SessionsTable;
}

export interface SqliteSessionStore extends SessionStore {
  close(): void;
}

export function createSqliteSessionStore(dbPath: string): SqliteSessionStore {
  const sqlite = new BetterSqlite3(dbPath);

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id   TEXT PRIMARY KEY,
      version      INTEGER NOT NULL,
      policy_digest TEXT NOT NULL,
      recent_messages TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `);

  const db = new Kysely<DB>({
    dialect: new SqliteDialect({ database: sqlite }),
  });

  return {
    async get(sessionId: SessionId): Promise<SessionRecord | null> {
      const row = await db
        .selectFrom("sessions")
        .selectAll()
        .where("session_id", "=", sessionId)
        .executeTakeFirst();

      if (row === undefined) return null;

      return {
        sessionId: row.session_id as SessionId,
        version: row.version,
        policyDigest: row.policy_digest,
        recentMessages: JSON.parse(row.recent_messages) as SessionRecord["recentMessages"],
        updatedAtMs: row.updated_at_ms,
      };
    },

    async put(
      record: SessionRecord,
      expectedVersion?: number,
    ): Promise<Result<void, PublicMeshError>> {
      let conflict = false;

      await db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom("sessions")
          .select("version")
          .where("session_id", "=", record.sessionId)
          .executeTakeFirst();

        const currentVersion = existing?.version ?? 0;

        if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
          conflict = true;
          return;
        }

        await trx
          .insertInto("sessions")
          .values({
            session_id: record.sessionId,
            version: record.version,
            policy_digest: record.policyDigest,
            recent_messages: JSON.stringify(record.recentMessages),
            updated_at_ms: record.updatedAtMs,
          })
          .onConflict((oc) =>
            oc.column("session_id").doUpdateSet({
              version: record.version,
              policy_digest: record.policyDigest,
              recent_messages: JSON.stringify(record.recentMessages),
              updated_at_ms: record.updatedAtMs,
            }),
          )
          .execute();
      });

      if (conflict) {
        return err(publicError(MeshErrorCode.Conflict, "version conflict"));
      }
      return ok(undefined);
    },

    close(): void {
      sqlite.close();
    },
  };
}

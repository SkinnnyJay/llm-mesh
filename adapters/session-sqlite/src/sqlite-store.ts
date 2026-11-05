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
import type { MetricsStore } from "@mesh/metrics";
import { chmodSync, statSync } from "node:fs";
import os from "node:os";
import { buildMetricsStore } from "./metrics-store.js";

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

export interface SqliteReplayMemory {
  has(sender: string, messageId: string, now?: number): Promise<boolean>;
  remember(
    sender: string,
    messageId: string,
    expiresAtMs: number,
    now?: number,
  ): Promise<boolean>;
}

export interface SqliteMeshStore {
  /**
   * Plain SessionStore, deliberately: the mesh store owns the connection, so
   * the handle is released through this object's close(). Widening this to
   * SqliteSessionStore would advertise a close() that does nothing.
   */
  sessionStore: SessionStore;
  replayMemory: SqliteReplayMemory;
  /** The admin console's metrics, in the same file. */
  metricsStore: MetricsStore;
  sessionCount(): Promise<number>;
  /** Replay records held, live or not yet swept. */
  replayCount(): Promise<number>;
  /** The database file's size in bytes. */
  fileSizeBytes(): number;
  close(): void;
}

export interface SqliteMetricsStore extends MetricsStore {
  close(): void;
}

function openPrivateDatabase(dbPath: string): BetterSqlite3.Database {
  const sqlite = new BetterSqlite3(dbPath);
  if (os.platform() !== "win32") {
    chmodSync(dbPath, 0o600);
  }
  return sqlite;
}

function buildSessionStore(
  sqlite: BetterSqlite3.Database,
  db: Kysely<DB>,
): SessionStore {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id   TEXT PRIMARY KEY,
      version      INTEGER NOT NULL,
      policy_digest TEXT NOT NULL,
      recent_messages TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `);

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
      expectedVersion: number,
    ): Promise<Result<void, PublicMeshError>> {
      let conflict = false;

      await db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom("sessions")
          .select("version")
          .where("session_id", "=", record.sessionId)
          .executeTakeFirst();

        const currentVersion = existing?.version ?? 0;

        if (currentVersion !== expectedVersion) {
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
  };
}

/** Owns one connection and the single flag that says whether it is closed. */
function openMeshDatabase(dbPath: string): {
  sqlite: BetterSqlite3.Database;
  db: Kysely<DB>;
  close: () => void;
} {
  const sqlite = openPrivateDatabase(dbPath);
  const db = new Kysely<DB>({ dialect: new SqliteDialect({ database: sqlite }) });
  let closed = false;
  return {
    sqlite,
    db,
    close: () => {
      if (closed) return;
      closed = true;
      sqlite.close();
    },
  };
}

function buildReplayMemory(sqlite: BetterSqlite3.Database): SqliteReplayMemory {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS replay_keys (
      sender       TEXT NOT NULL,
      message_id   TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      PRIMARY KEY (sender, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_replay_expires ON replay_keys(expires_at_ms);
  `);

  const stmtHas = sqlite.prepare<[string, string, number], { found: number }>(
    `SELECT 1 AS found FROM replay_keys WHERE sender = ? AND message_id = ? AND expires_at_ms >= ?`,
  );
  // Never shortens a live entry: a later, shorter-lived record of the same id
  // (a checkpoint adopting it, say) must not reopen the replay window early.
  const stmtRemember = sqlite.prepare<[string, string, number], void>(
    `INSERT INTO replay_keys (sender, message_id, expires_at_ms) VALUES (?, ?, ?)
     ON CONFLICT (sender, message_id)
     DO UPDATE SET expires_at_ms = MAX(expires_at_ms, excluded.expires_at_ms)`,
  );
  const stmtClean = sqlite.prepare<[number], void>(
    `DELETE FROM replay_keys WHERE expires_at_ms < ?`,
  );

  // One synchronous transaction, so the check and the write cannot interleave
  // with another caller's: better-sqlite3 runs it to completion in one call.
  // The sweep runs first, so a row still present afterwards is live.
  const claim = sqlite.transaction(
    (sender: string, messageId: string, expiresAtMs: number, now: number): boolean => {
      stmtClean.run(now);
      const live = stmtHas.get(sender, messageId, now) !== undefined;
      stmtRemember.run(sender, messageId, expiresAtMs);
      return !live;
    },
  );

  return {
    async has(sender, messageId, now = Date.now()) {
      // No sweep here: stmtHas already excludes expired rows and remember()
      // keeps the table swept, so a DELETE on every admission is pure cost.
      const row = stmtHas.get(sender, messageId, now);
      return row !== undefined;
    },
    async remember(sender, messageId, expiresAtMs, now = Date.now()) {
      return claim(sender, messageId, expiresAtMs, now);
    },
  };
}

export function createSqliteSessionStore(dbPath: string): SqliteSessionStore {
  const { sqlite, db, close } = openMeshDatabase(dbPath);
  return { ...buildSessionStore(sqlite, db), close };
}

export function createSqliteMeshStore(dbPath: string): SqliteMeshStore {
  const { sqlite, db, close } = openMeshDatabase(dbPath);
  const sessionStore = buildSessionStore(sqlite, db);
  const replayMemory = buildReplayMemory(sqlite);
  const metricsStore = buildMetricsStore(sqlite);
  const stmtCount = sqlite.prepare<[], { count: number }>(`SELECT COUNT(*) AS count FROM sessions`);
  const stmtReplayCount = sqlite.prepare<[], { count: number }>(
    `SELECT COUNT(*) AS count FROM replay_keys`,
  );

  return {
    sessionStore,
    replayMemory,
    metricsStore,
    sessionCount: async () => stmtCount.get()?.count ?? 0,
    replayCount: async () => stmtReplayCount.get()?.count ?? 0,
    fileSizeBytes: () => {
      try {
        return statSync(dbPath).size;
      } catch {
        return 0;
      }
    },
    close,
  };
}

/** Metrics on their own connection, for tools and tests that need nothing else. */
export function createSqliteMetricsStore(dbPath: string): SqliteMetricsStore {
  const { sqlite, close } = openMeshDatabase(dbPath);
  return { ...buildMetricsStore(sqlite), close };
}

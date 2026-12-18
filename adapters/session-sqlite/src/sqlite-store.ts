import { chmodSync } from "node:fs";
import os from "node:os";
import {
  err,
  MeshErrorCode,
  OWNER_ONLY_FILE_MODE,
  ok,
  type PublicMeshError,
  publicError,
  type Result,
  type SessionId,
} from "@mesh/domain";
import type { SessionRecord, SessionStore } from "@mesh/sessions";
import BetterSqlite3 from "better-sqlite3";
import { Kysely, SqliteDialect, type Transaction } from "kysely";

interface SessionsTable {
  session_id: string;
  version: number;
  policy_digest: string;
  recent_messages: string;
  updated_at_ms: number;
  owner_node_id: string | null;
}

interface DB {
  sessions: SessionsTable;
}

/**
 * Sessions kept before the least recently updated are dropped. Without a bound
 * every new session id a hostile sender invents stays on disk for ever; a node
 * that serves strangers should also require grants (`trustedGrantRoots`).
 */
export const DEFAULT_MAX_SESSIONS = 10_000;

export interface SqliteStoreOptions {
  maxSessions?: number;
}

export interface SqliteSessionStore extends SessionStore {
  close(): void;
}

export interface SqliteReplayMemory {
  has(sender: string, messageId: string, now?: number): Promise<boolean>;
  remember(sender: string, messageId: string, expiresAtMs: number, now?: number): Promise<boolean>;
}

export interface SqliteMeshStore {
  /**
   * Plain SessionStore, deliberately: the mesh store owns the connection, so
   * the handle is released through this object's close(). Widening this to
   * SqliteSessionStore would advertise a close() that does nothing.
   */
  sessionStore: SessionStore;
  replayMemory: SqliteReplayMemory;
  sessionCount(): Promise<number>;
  close(): void;
}

function openPrivateDatabase(dbPath: string): BetterSqlite3.Database {
  const sqlite = new BetterSqlite3(dbPath);
  if (os.platform() !== "win32") {
    chmodSync(dbPath, OWNER_ONLY_FILE_MODE);
  }
  return sqlite;
}

/** Databases written before sessions had an owner lack the column. */
function addOwnerColumn(sqlite: BetterSqlite3.Database): void {
  const columns = sqlite.pragma("table_info(sessions)") as { name: string }[];
  if (columns.some((column) => column.name === "owner_node_id")) return;
  sqlite.exec("ALTER TABLE sessions ADD COLUMN owner_node_id TEXT");
}

function createSessionsTable(sqlite: BetterSqlite3.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id   TEXT PRIMARY KEY,
      version      INTEGER NOT NULL,
      policy_digest TEXT NOT NULL,
      recent_messages TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      owner_node_id TEXT
    )
  `);
  addOwnerColumn(sqlite);
}

function toRecord(row: SessionsTable): SessionRecord {
  return {
    sessionId: row.session_id as SessionId,
    version: row.version,
    policyDigest: row.policy_digest,
    recentMessages: JSON.parse(row.recent_messages) as SessionRecord["recentMessages"],
    updatedAtMs: row.updated_at_ms,
    ...(row.owner_node_id === null ? {} : { ownerNodeId: row.owner_node_id }),
  };
}

/** Keeps the newest `maxSessions` rows by update time; never drops the row just written. */
async function dropOldestSessions(
  trx: Transaction<DB>,
  keep: string,
  maxSessions: number,
): Promise<void> {
  await trx
    .deleteFrom("sessions")
    .where("session_id", "!=", keep)
    .where("session_id", "in", (sub) =>
      sub
        .selectFrom("sessions")
        .select("session_id")
        .orderBy("updated_at_ms", "desc")
        .limit(-1)
        .offset(maxSessions),
    )
    .execute();
}

function buildSessionStore(
  sqlite: BetterSqlite3.Database,
  db: Kysely<DB>,
  maxSessions: number,
): SessionStore {
  createSessionsTable(sqlite);

  return {
    async get(sessionId: SessionId): Promise<SessionRecord | null> {
      const row = await db
        .selectFrom("sessions")
        .selectAll()
        .where("session_id", "=", sessionId)
        .executeTakeFirst();

      if (row === undefined) return null;

      return toRecord(row);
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
            owner_node_id: record.ownerNodeId ?? null,
          })
          .onConflict((oc) =>
            oc.column("session_id").doUpdateSet({
              version: record.version,
              policy_digest: record.policyDigest,
              recent_messages: JSON.stringify(record.recentMessages),
              updated_at_ms: record.updatedAtMs,
              owner_node_id: record.ownerNodeId ?? null,
            }),
          )
          .execute();

        if (existing === undefined) await dropOldestSessions(trx, record.sessionId, maxSessions);
      });

      if (conflict) {
        return err(publicError(MeshErrorCode.Conflict, "version conflict"));
      }
      return ok(undefined);
    },
  };
}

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

function checkedMaxSessions(options: SqliteStoreOptions): number {
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  if (!Number.isInteger(maxSessions) || maxSessions < 1) {
    throw new TypeError("maxSessions must be a positive integer");
  }
  return maxSessions;
}

export function createSqliteSessionStore(
  dbPath: string,
  options: SqliteStoreOptions = {},
): SqliteSessionStore {
  const maxSessions = checkedMaxSessions(options);
  const { sqlite, db, close } = openMeshDatabase(dbPath);
  return { ...buildSessionStore(sqlite, db, maxSessions), close };
}

export function createSqliteMeshStore(
  dbPath: string,
  options: SqliteStoreOptions = {},
): SqliteMeshStore {
  const maxSessions = checkedMaxSessions(options);
  const { sqlite, db, close } = openMeshDatabase(dbPath);
  const sessionStore = buildSessionStore(sqlite, db, maxSessions);
  const replayMemory = buildReplayMemory(sqlite);
  const stmtCount = sqlite.prepare<[], { count: number }>(`SELECT COUNT(*) AS count FROM sessions`);

  return {
    sessionStore,
    replayMemory,
    sessionCount: async () => stmtCount.get()?.count ?? 0,
    close,
  };
}

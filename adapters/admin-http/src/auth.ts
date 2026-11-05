import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/** How long a console login lasts. */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1_000;
/** Failed logins one address may make per window before it is refused outright. */
export const MAX_FAILED_LOGINS = 5;
export const FAILED_LOGIN_WINDOW_MS = 60_000;
/** Sessions held at once; the oldest goes first, so a login loop cannot grow memory. */
const MAX_SESSIONS = 256;
const MAX_TRACKED_ADDRESSES = 4_096;

export const SESSION_COOKIE = "mesh_admin";

export interface AdminAuth {
  /** Whether a password is the admin password. Constant time in its length. */
  verify(password: string): boolean;
  /** Whether this address has failed too often and must wait. */
  locked(address: string, nowMs: number): boolean;
  /** Notes a failure from this address. */
  failed(address: string, nowMs: number): void;
  /** Starts a session and returns its token. */
  startSession(nowMs: number): string;
  validSession(token: string | undefined, nowMs: number): boolean;
  endSession(token: string | undefined): void;
}

/**
 * The admin password is hashed once at startup with a random salt and then
 * compared by digest, so the comparison takes the same time whatever the
 * submitted password is, and the plain password is not kept beside the
 * sessions it unlocks.
 */
export function createAdminAuth(password: string): AdminAuth {
  if (password.length < 12) {
    throw new TypeError("the admin password must be at least 12 characters");
  }
  const salt = randomBytes(16);
  const digest = (candidate: string): Buffer => scryptSync(candidate, salt, 32);
  const expected = digest(password);
  const sessions = new Map<string, number>();
  const failures = new Map<string, { count: number; windowStartMs: number }>();

  return {
    verify(candidate) {
      // Bounded, so a megabyte "password" cannot make each attempt expensive.
      if (candidate.length === 0 || candidate.length > 1_024) return false;
      return timingSafeEqual(digest(candidate), expected);
    },
    locked(address, nowMs) {
      const entry = failures.get(address);
      if (entry === undefined) return false;
      if (nowMs - entry.windowStartMs >= FAILED_LOGIN_WINDOW_MS) {
        failures.delete(address);
        return false;
      }
      return entry.count >= MAX_FAILED_LOGINS;
    },
    failed(address, nowMs) {
      const entry = failures.get(address);
      if (entry === undefined || nowMs - entry.windowStartMs >= FAILED_LOGIN_WINDOW_MS) {
        if (failures.size >= MAX_TRACKED_ADDRESSES) {
          failures.delete(failures.keys().next().value!);
        }
        failures.set(address, { count: 1, windowStartMs: nowMs });
      } else {
        entry.count += 1;
      }
    },
    startSession(nowMs) {
      const token = randomBytes(32).toString("base64url");
      if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
      sessions.set(token, nowMs + SESSION_TTL_MS);
      return token;
    },
    validSession(token, nowMs) {
      if (token === undefined) return false;
      const expiresAtMs = sessions.get(token);
      if (expiresAtMs === undefined) return false;
      if (expiresAtMs <= nowMs) {
        sessions.delete(token);
        return false;
      }
      return true;
    },
    endSession(token) {
      if (token !== undefined) sessions.delete(token);
    },
  };
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

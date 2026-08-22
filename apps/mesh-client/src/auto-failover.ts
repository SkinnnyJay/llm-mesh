import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MeshErrorCode } from "@mesh/domain";
import { createSilentLogger, type MeshLogger } from "@mesh/logging";
import { SessionCheckpointSchema, type SessionCheckpoint } from "@mesh/protocol";
import { NodeRejectedError, chat } from "./chat.js";
import { fetchCheckpoint, rehydrate } from "./failover.js";

export interface ChatWithFailoverOptions {
  /** Primary URL first, then fallbacks in order. */
  urls: string[];
  message: string;
  sessionId: string;
  private?: boolean;
  /** When set, last checkpoint per sessionId is cached here as checkpoints/{sessionId}.json */
  stateDir?: string;
  /** Path to a grant file; presented on every attempt, primary and fallback. */
  grantPath?: string;
  /** Shared secret for nodes that guard their checkpoint export. */
  checkpointToken?: string;
  /** Opt-in challenge–response before each URL's chat(). */
  requireAttestation?: boolean;
  expectedNodeId?: string;
}

/**
 * A node that answers with an error code has admitted and judged the request,
 * and only an unavailable executor says another node might do better. Retrying
 * a refusal elsewhere would let the client route around the policy the node
 * just enforced, so every other code ends the attempt.
 */
function mayTryAnotherNode(error: unknown): boolean {
  return (
    !(error instanceof NodeRejectedError) ||
    error.code === MeshErrorCode.ExecutorUnavailable
  );
}

/**
 * Sends a chat message to the primary URL; on transport/connection failure
 * rehydrates from the last known checkpoint and tries each fallback URL in
 * order.  Returns the answer text or throws a descriptive error if every URL
 * fails.  A node that refuses the work on policy ends the attempt instead of
 * being retried elsewhere.
 */
export async function chatWithFailover(
  options: ChatWithFailoverOptions,
  logger: MeshLogger = createSilentLogger(),
): Promise<string> {
  const { urls, message, sessionId, stateDir, grantPath } = options;
  const isPrivate = options.private ?? false;
  const requireAttestation = options.requireAttestation ?? false;
  const expectedNodeId = options.expectedNodeId;
  const auth =
    options.checkpointToken === undefined ? {} : { token: options.checkpointToken };
  const attestOpts = {
    requireAttestation,
    ...(expectedNodeId !== undefined ? { expectedNodeId } : {}),
  };

  if (urls.length === 0) {
    throw new Error("chatWithFailover: at least one URL is required");
  }
  if (stateDir !== undefined) {
    assertSafeCacheSessionId(sessionId);
  }

  /**
   * Best effort, but sequenced: a detached promise meant the turn returned
   * while the on-disk resume cursor was still being decided, so callers that
   * exited promptly lost it and tests had to sleep and hope. A guarded or
   * unreachable export must still never fail a successful turn.
   */
  async function cacheCheckpoint(url: string): Promise<void> {
    if (stateDir === undefined) return;
    try {
      const checkpoint = await fetchCheckpoint(url, sessionId, auth);
      if (checkpoint !== null) await saveCheckpoint(stateDir, sessionId, checkpoint);
    } catch {
      // non-fatal
    }
  }

  // We checked urls.length > 0 above.
  const primaryUrl = urls[0]!;
  const fallbackUrls = urls.slice(1);

  // --- Happy path: try primary ---
  try {
    const answer = await chat(
      {
        url: primaryUrl,
        message,
        sessionId,
        private: isPrivate,
        ...attestOpts,
        ...(stateDir === undefined ? {} : { stateDir }),
        ...(grantPath === undefined ? {} : { grantPath }),
      },
      logger,
    );
    await cacheCheckpoint(primaryUrl);
    return answer;
  } catch (error) {
    if (!mayTryAnotherNode(error)) throw error;
    // Primary failed — fall through to failover logic below.
  }

  // --- Obtain checkpoint ---
  const checkpoint = await loadCheckpoint(
    primaryUrl,
    fallbackUrls,
    sessionId,
    stateDir,
    auth,
  );
  if (checkpoint === null) {
    throw new Error(
      `chatWithFailover: primary node ${primaryUrl} is unreachable and no checkpoint is available for session ${sessionId}`,
    );
  }

  // --- Try each fallback ---
  const errors: string[] = [];
  for (const url of fallbackUrls) {
    try {
      await rehydrate(url, checkpoint);
      logger.warn({
        event: "client.failover",
        sessionId,
        from: primaryUrl,
        to: url,
        checkpointVersion: checkpoint.version,
      });
      const answer = await chat(
        {
          url,
          message,
          sessionId,
          private: isPrivate,
          ...attestOpts,
          ...(stateDir === undefined ? {} : { stateDir }),
          ...(grantPath === undefined ? {} : { grantPath }),
        },
        logger,
      );
      await cacheCheckpoint(url);
      return answer;
    } catch (err) {
      if (!mayTryAnotherNode(err)) throw err;
      errors.push(`${url}: ${(err as Error).message}`);
    }
  }

  throw new Error(
    `chatWithFailover: all fallback nodes failed for session ${sessionId}. Errors: ${errors.join("; ")}`,
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function loadCheckpoint(
  primaryUrl: string,
  fallbackUrls: string[],
  sessionId: string,
  stateDir: string | undefined,
  auth: { token?: string },
): Promise<SessionCheckpoint | null> {
  // 1. Disk cache (fastest and works when primary is dead)
  if (stateDir !== undefined) {
    const cached = await loadCheckpointFromDisk(stateDir, sessionId);
    if (cached !== null) return cached;
  }

  // 2. Try to fetch from the primary (it may have died mid-request but stored the cp)
  const fromPrimary = await fetchCheckpoint(primaryUrl, sessionId, auth).catch(
    () => null,
  );
  if (fromPrimary !== null) return fromPrimary;

  // 3. Try fetching from any fallback that is still up
  for (const url of fallbackUrls) {
    const cp = await fetchCheckpoint(url, sessionId, auth).catch(() => null);
    if (cp !== null) return cp;
  }

  return null;
}

async function loadCheckpointFromDisk(
  stateDir: string,
  sessionId: string,
): Promise<SessionCheckpoint | null> {
  try {
    const raw = await readFile(checkpointPath(stateDir, sessionId), "utf8");
    const checkpoint = SessionCheckpointSchema.safeParse(JSON.parse(raw));
    return checkpoint.success ? checkpoint.data : null;
  } catch {
    return null;
  }
}

async function saveCheckpoint(
  stateDir: string,
  sessionId: string,
  checkpoint: SessionCheckpoint,
): Promise<void> {
  const dir = path.join(stateDir, "checkpoints");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = checkpointPath(stateDir, sessionId);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(checkpoint), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  if (os.platform() !== "win32") {
    await chmod(dir, 0o700);
    await chmod(file, 0o600);
  }
}

function checkpointPath(stateDir: string, sessionId: string): string {
  assertSafeCacheSessionId(sessionId);
  return path.join(stateDir, "checkpoints", `${sessionId}.json`);
}

function assertSafeCacheSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
    throw new Error("mesh-client: invalid session id for checkpoint cache");
  }
}

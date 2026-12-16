import { MeshErrorCode } from "@mesh/domain";
import { createSilentLogger, type MeshLogger } from "@mesh/logging";
import type { SessionCheckpoint } from "@mesh/protocol";
import { chat, NodeRejectedError } from "./chat.js";
import {
  assertSafeCacheSessionId,
  loadCheckpointFromDisk,
  saveCheckpoint,
} from "./checkpoint-cache.js";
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

function mayTryAnotherNode(error: unknown): boolean {
  return !(error instanceof NodeRejectedError) || error.code === MeshErrorCode.ExecutorUnavailable;
}

type Auth = { token?: string };

/** One chat attempt against one node, caching its checkpoint when it answers. */
async function attempt(
  url: string,
  options: ChatWithFailoverOptions,
  logger: MeshLogger,
): Promise<string> {
  const { message, sessionId, stateDir, grantPath, expectedNodeId } = options;
  const answer = await chat(
    {
      url,
      message,
      sessionId,
      private: options.private ?? false,
      requireAttestation: options.requireAttestation ?? false,
      ...(expectedNodeId !== undefined ? { expectedNodeId } : {}),
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(grantPath === undefined ? {} : { grantPath }),
    },
    logger,
  );
  await cacheCheckpoint(url, options);
  return answer;
}

async function cacheCheckpoint(url: string, options: ChatWithFailoverOptions): Promise<void> {
  const { stateDir, sessionId } = options;
  if (stateDir === undefined) return;
  try {
    const checkpoint = await fetchCheckpoint(url, sessionId, authFor(options));
    if (checkpoint !== null) await saveCheckpoint(stateDir, sessionId, checkpoint);
  } catch {
    // Non-fatal.
  }
}

function authFor(options: ChatWithFailoverOptions): Auth {
  return options.checkpointToken === undefined ? {} : { token: options.checkpointToken };
}

interface Handover {
  primaryUrl: string;
  fallbackUrls: string[];
  checkpoint: SessionCheckpoint;
}

/** Rehydrates each fallback in turn until one answers. */
async function tryFallbacks(
  handover: Handover,
  options: ChatWithFailoverOptions,
  logger: MeshLogger,
): Promise<string> {
  const { primaryUrl, fallbackUrls, checkpoint } = handover;
  const { sessionId } = options;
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
      return await attempt(url, options, logger);
    } catch (err) {
      if (!mayTryAnotherNode(err)) throw err;
      errors.push(`${url}: ${(err as Error).message}`);
    }
  }

  throw new Error(
    `chatWithFailover: all fallback nodes failed for session ${sessionId}. Errors: ${errors.join("; ")}`,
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
  const { urls, sessionId, stateDir } = options;
  const [primaryUrl, ...fallbackUrls] = urls;
  if (primaryUrl === undefined) {
    throw new Error("chatWithFailover: at least one URL is required");
  }
  if (stateDir !== undefined) {
    assertSafeCacheSessionId(sessionId);
  }

  try {
    return await attempt(primaryUrl, options, logger);
  } catch (error) {
    if (!mayTryAnotherNode(error)) throw error;
  }

  const checkpoint = await loadCheckpoint(
    primaryUrl,
    fallbackUrls,
    sessionId,
    stateDir,
    authFor(options),
  );
  if (checkpoint === null) {
    throw new Error(
      `chatWithFailover: primary node ${primaryUrl} is unreachable and no checkpoint is available for session ${sessionId}`,
    );
  }

  return tryFallbacks({ primaryUrl, fallbackUrls, checkpoint }, options, logger);
}

async function loadCheckpoint(
  primaryUrl: string,
  fallbackUrls: string[],
  sessionId: string,
  stateDir: string | undefined,
  auth: { token?: string },
): Promise<SessionCheckpoint | null> {
  if (stateDir !== undefined) {
    const cached = await loadCheckpointFromDisk(stateDir, sessionId);
    if (cached !== null) return cached;
  }

  const fromPrimary = await fetchCheckpoint(primaryUrl, sessionId, auth).catch(() => null);
  if (fromPrimary !== null) return fromPrimary;

  for (const url of fallbackUrls) {
    const cp = await fetchCheckpoint(url, sessionId, auth).catch(() => null);
    if (cp !== null) return cp;
  }

  return null;
}

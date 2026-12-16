import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OWNER_ONLY_DIR_MODE, OWNER_ONLY_FILE_MODE } from "@mesh/domain";
import { type SessionCheckpoint, SessionCheckpointSchema } from "@mesh/protocol";

export async function loadCheckpointFromDisk(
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

export async function saveCheckpoint(
  stateDir: string,
  sessionId: string,
  checkpoint: SessionCheckpoint,
): Promise<void> {
  const dir = path.join(stateDir, "checkpoints");
  await mkdir(dir, { recursive: true, mode: OWNER_ONLY_DIR_MODE });
  const file = checkpointPath(stateDir, sessionId);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(checkpoint), {
      encoding: "utf8",
      mode: OWNER_ONLY_FILE_MODE,
    });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  if (os.platform() !== "win32") {
    await chmod(dir, OWNER_ONLY_DIR_MODE);
    await chmod(file, OWNER_ONLY_FILE_MODE);
  }
}

function checkpointPath(stateDir: string, sessionId: string): string {
  assertSafeCacheSessionId(sessionId);
  return path.join(stateDir, "checkpoints", `${sessionId}.json`);
}

export function assertSafeCacheSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
    throw new Error("mesh-client: invalid session id for checkpoint cache");
  }
}

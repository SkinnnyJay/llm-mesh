import { access, constants, readFile } from "node:fs/promises";
import path from "node:path";
import { assertManifestMatchesDist, verifySignedManifest } from "@mesh/attest";
import { type IdentityProvider, loadOrCreateIdentity } from "@mesh/identity";
import { createSqliteMeshStore } from "@mesh/session-sqlite";
import type { AddCheck } from "./doctor-report.js";

export interface LocalIdentity {
  identity?: IdentityProvider;
  nodeId?: string;
}

export async function checkIdentity(add: AddCheck, dataDir: string): Promise<LocalIdentity> {
  const identityPath = path.join(dataDir, "identity.json");
  const local: LocalIdentity = {};
  try {
    await access(identityPath, constants.F_OK);
    local.identity = await loadOrCreateIdentity(identityPath);
    local.nodeId = await local.identity.getNodeId();
    add("ok", "identity", local.nodeId);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      add("warn", "identity", "missing (will be created on start)");
    } else {
      add("fail", "identity", (err as Error).message);
    }
  }
  return local;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch {
    // Missing is expected before first start.
    return false;
  }
}

export async function checkSqlite(add: AddCheck, dataDir: string): Promise<void> {
  const dbPath = path.join(dataDir, "sessions.sqlite");
  if (!(await exists(dbPath))) {
    add("warn", "sqlite", "missing (ok before first start)");
    return;
  }
  let store: ReturnType<typeof createSqliteMeshStore> | undefined;
  try {
    store = createSqliteMeshStore(dbPath);
    add("ok", "sqlite");
  } catch (err) {
    add("fail", "sqlite", (err as Error).message);
  } finally {
    store?.close();
  }
}

export async function checkManifest(
  add: AddCheck,
  manifestPath: string,
  dist: string | undefined,
): Promise<void> {
  try {
    const parsed: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
    const result =
      dist === undefined
        ? await verifySignedManifest(parsed)
        : await assertManifestMatchesDist(parsed, await readFile(dist));
    if (!result.ok) {
      add("fail", "manifest", result.error.message);
      return;
    }
    add("ok", "manifest", dist === undefined ? manifestPath : `${manifestPath} (dist verified)`);
  } catch (e) {
    add("fail", "manifest", (e as Error).message);
  }
}

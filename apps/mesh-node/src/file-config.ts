/**
 * The YAML layer, plus the merge that resolves argv over environment over file
 * over built-ins. The other two layers live in config-env.ts and config-cli.ts;
 * everything they share is in config-shape.ts.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseAllDocuments } from "yaml";
import {
  CHECKPOINT_TOKEN_FILE_ERROR,
  FORBIDDEN_FILE_KEYS,
  MeshNodeFileConfigSchema,
  type MergedNodeConfig,
  type MeshNodeFileConfig,
  type NodeConfigOverlay,
} from "./config-shape.js";

function assertNoForbiddenKeys(raw: Record<string, unknown>): void {
  if ("checkpointToken" in raw) {
    throw new Error(CHECKPOINT_TOKEN_FILE_ERROR);
  }
  for (const key of FORBIDDEN_FILE_KEYS) {
    if (key in raw && key !== "checkpointToken") {
      throw new Error(`${key} cannot be set from config; pass the matching CLI flag`);
    }
  }
}

export function parseMeshNodeYaml(text: string): MeshNodeFileConfig {
  const docs = parseAllDocuments(text, { logLevel: "error", prettyErrors: false });
  if (docs.length > 1) {
    throw new Error("config file must contain a single YAML document");
  }
  const doc = docs[0];
  if (doc === undefined) {
    throw new Error("config file is empty");
  }
  const issues = [...doc.errors, ...doc.warnings];
  if (issues.length > 0) {
    throw new Error(issues.map((issue) => issue.message).join("; "));
  }
  const raw = doc.toJSON() as unknown;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      raw === null || raw === undefined
        ? "config file is empty"
        : "config file must be a YAML mapping",
    );
  }
  assertNoForbiddenKeys(raw as Record<string, unknown>);
  return MeshNodeFileConfigSchema.parse(raw);
}

/**
 * File keys the merged config carries as strings while the file schema also
 * accepts a number (`port: 8787` and `port: "8787"` are both valid YAML).
 *
 * One list decides both which keys skip the plain copy and which get
 * stringified. Splitting it in two lets a dual-typed key be added to the schema
 * and missed in one half, putting a raw number where the rest of the code
 * expects a string — and the copy below writes through an unchecked cast, so
 * nothing would catch it. `file-config-coercion.test.ts` guards the set.
 *
 * `mdnsPeersTimeoutMs` and `nostrPeersTimeoutMs` are absent on purpose: they
 * are plain numbers in both the file and the merged config.
 */
const STRINGIFIED_FILE_KEYS: ReadonlySet<string> = new Set([
  "port",
  "libp2pPort",
  "cliAgentTimeoutSeconds",
  "relayDataLimitBytes",
  "relayDurationLimitMs",
  "relayMaxReservations",
  "maxConcurrentPerSender",
  "maxRequestsPerMinutePerSender",
  "maxConnectionsPerAddress",
  "maxConnections",
]);

/** Exposed so a test can prove the set matches what the schema accepts. */
export const STRINGIFIED_NODE_FILE_KEYS: readonly string[] = [
  ...STRINGIFIED_FILE_KEYS,
].sort();

function fileToOverlay(file: MeshNodeFileConfig): NodeConfigOverlay {
  const out: NodeConfigOverlay = {};
  for (const [key, value] of Object.entries(file)) {
    if (value === undefined || key === "peers") continue;
    (out as Record<string, unknown>)[key] = STRINGIFIED_FILE_KEYS.has(key)
      ? String(value)
      : value;
  }
  // Rebuilt rather than copied: the overlay carries only the two fields the
  // rest of the code reads, not whatever else the file's peer entry held.
  if (file.peers !== undefined) {
    out.peers = file.peers.map((peer) => ({
      baseUrl: peer.baseUrl,
      trustProfile: peer.trustProfile,
    }));
  }
  return out;
}

export interface LoadMeshNodeFileConfigResult {
  path: string | undefined;
  value: MeshNodeFileConfig;
}

export async function loadMeshNodeFileConfig(options: {
  cwd?: string;
  configPath?: string;
}): Promise<LoadMeshNodeFileConfigResult> {
  const cwd = options.cwd ?? process.cwd();
  if (options.configPath !== undefined) {
    const resolved = path.resolve(cwd, options.configPath);
    let text: string;
    try {
      text = await readFile(resolved, "utf8");
    } catch {
      throw new Error(`config file not found: ${resolved}`);
    }
    return { path: resolved, value: parseMeshNodeYaml(text) };
  }

  for (const name of ["mesh-node.yaml", "mesh-node.yml"] as const) {
    const candidate = path.join(cwd, name);
    try {
      const text = await readFile(candidate, "utf8");
      return { path: candidate, value: parseMeshNodeYaml(text) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return { path: undefined, value: {} };
}

export function mergeNodeConfig(layers: {
  builtIns: MergedNodeConfig;
  fromFile: MeshNodeFileConfig;
  fromEnvPresent: NodeConfigOverlay;
  fromCli: NodeConfigOverlay;
}): MergedNodeConfig {
  const fileOverlay = fileToOverlay(layers.fromFile);
  const cliPeers = layers.fromCli.peers;
  const { peers: _filePeers, ...fileWithoutPeers } = fileOverlay;
  const { peers: _cliPeers, ...cliWithoutPeers } = layers.fromCli;

  const merged: MergedNodeConfig = {
    ...layers.builtIns,
    ...fileWithoutPeers,
    ...layers.fromEnvPresent,
    ...cliWithoutPeers,
    peers: layers.builtIns.peers,
  };

  if (cliPeers !== undefined) {
    merged.peers = cliPeers;
  } else if (fileOverlay.peers !== undefined) {
    merged.peers = fileOverlay.peers;
  }

  return merged;
}

export {
  MeshNodeFileConfigSchema,
  NODE_BUILTINS,
  type MergedNodeConfig,
  type MeshNodeFileConfig,
  type NodeConfigOverlay,
  type NodePeerRef,
} from "./config-shape.js";
export { presentNodeEnvOverrides } from "./config-env.js";
export { pickNodeCliOverrides } from "./config-cli.js";

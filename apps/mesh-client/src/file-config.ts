import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseAllDocuments } from "yaml";
import { z } from "zod";

const CHECKPOINT_TOKEN_FILE_ERROR =
  "checkpointToken cannot be set from config; use MESH_CHECKPOINT_TOKEN or --checkpoint-token";

export const MeshClientFileConfigSchema = z
  .object({
    url: z.string().min(1).optional(),
    fallbackUrls: z.array(z.string().min(1)).optional(),
    stateDir: z.string().min(1).optional(),
    grant: z.string().min(1).optional(),
    logDir: z.string().min(1).optional(),
    logName: z.string().min(1).optional(),
    logLevel: z.enum(["error", "warn", "info", "debug"]).optional(),
    requireAttestation: z.boolean().optional(),
    expectNodeId: z.string().min(1).optional(),
  })
  .strict();

export type MeshClientFileConfig = z.infer<typeof MeshClientFileConfigSchema>;

export interface MergedClientConfig {
  url?: string;
  fallbackUrls: string[];
  stateDir?: string;
  /** Path to a grant file. A path, not a secret — the grant itself is public. */
  grant?: string;
  checkpointToken?: string;
  logDir?: string;
  logName?: string;
  logLevel?: string;
  requireAttestation: boolean;
  expectNodeId?: string;
}

export type ClientConfigOverlay = Partial<MergedClientConfig>;

export const CLIENT_BUILTINS: MergedClientConfig = {
  fallbackUrls: [],
  requireAttestation: false,
};

function isPresent(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  return typeof value === "string" ? value : undefined;
}

export function presentClientEnvOverrides(
  env: NodeJS.ProcessEnv = process.env,
): ClientConfigOverlay {
  const out: ClientConfigOverlay = {};
  const url = isPresent(env, "MESH_NODE_URL");
  if (url !== undefined) out.url = url;
  const grant = isPresent(env, "MESH_GRANT");
  if (grant !== undefined) out.grant = grant;
  const checkpointToken = isPresent(env, "MESH_CHECKPOINT_TOKEN");
  if (checkpointToken !== undefined) out.checkpointToken = checkpointToken;
  const logDir = isPresent(env, "MESH_LOG_DIR");
  if (logDir !== undefined) out.logDir = logDir;
  const logName = isPresent(env, "MESH_LOG_NAME");
  if (logName !== undefined) out.logName = logName;
  const logLevel = isPresent(env, "MESH_LOG_LEVEL");
  if (logLevel !== undefined) out.logLevel = logLevel;
  const requireAttestation = isPresent(env, "MESH_REQUIRE_ATTESTATION");
  if (requireAttestation !== undefined) {
    out.requireAttestation = requireAttestation === "1";
  }
  const expectNodeId = isPresent(env, "MESH_EXPECT_NODE_ID");
  if (expectNodeId !== undefined) out.expectNodeId = expectNodeId;
  return out;
}

export function parseMeshClientYaml(text: string): MeshClientFileConfig {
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
  if ("checkpointToken" in (raw as Record<string, unknown>)) {
    throw new Error(CHECKPOINT_TOKEN_FILE_ERROR);
  }
  return MeshClientFileConfigSchema.parse(raw);
}

export interface LoadMeshClientFileConfigResult {
  path: string | undefined;
  value: MeshClientFileConfig;
}

export async function loadMeshClientFileConfig(options: {
  cwd?: string;
  configPath?: string;
}): Promise<LoadMeshClientFileConfigResult> {
  const cwd = options.cwd ?? process.cwd();
  if (options.configPath !== undefined) {
    const resolved = path.resolve(cwd, options.configPath);
    let text: string;
    try {
      text = await readFile(resolved, "utf8");
    } catch {
      throw new Error(`config file not found: ${resolved}`);
    }
    return { path: resolved, value: parseMeshClientYaml(text) };
  }

  for (const name of ["mesh-client.yaml", "mesh-client.yml"] as const) {
    const candidate = path.join(cwd, name);
    try {
      const text = await readFile(candidate, "utf8");
      return { path: candidate, value: parseMeshClientYaml(text) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return { path: undefined, value: {} };
}

export function mergeClientConfig(layers: {
  builtIns: MergedClientConfig;
  fromFile: MeshClientFileConfig;
  fromEnvPresent: ClientConfigOverlay;
  fromCli: ClientConfigOverlay;
}): MergedClientConfig {
  const merged = {
    ...layers.builtIns,
    ...layers.fromFile,
    ...layers.fromEnvPresent,
    ...layers.fromCli,
  };
  // exactOptionalPropertyTypes: omit keys rather than assign undefined.
  const out: MergedClientConfig = {
    fallbackUrls:
      layers.fromCli.fallbackUrls ??
      layers.fromFile.fallbackUrls ??
      layers.builtIns.fallbackUrls,
    requireAttestation:
      layers.fromCli.requireAttestation ??
      layers.fromEnvPresent.requireAttestation ??
      layers.fromFile.requireAttestation ??
      layers.builtIns.requireAttestation,
  };
  if (merged.url !== undefined) out.url = merged.url;
  if (merged.stateDir !== undefined) out.stateDir = merged.stateDir;
  if (merged.grant !== undefined) out.grant = merged.grant;
  if (merged.checkpointToken !== undefined) out.checkpointToken = merged.checkpointToken;
  if (merged.logDir !== undefined) out.logDir = merged.logDir;
  if (merged.logName !== undefined) out.logName = merged.logName;
  if (merged.logLevel !== undefined) out.logLevel = merged.logLevel;
  if (merged.expectNodeId !== undefined) out.expectNodeId = merged.expectNodeId;
  return out;
}

export function pickClientCliOverrides(
  getSource: (name: string) => string | undefined,
  options: Record<string, unknown>,
): ClientConfigOverlay {
  const out: ClientConfigOverlay = {};
  if (getSource("url") === "cli" && typeof options.url === "string") {
    out.url = options.url;
  }
  if (getSource("stateDir") === "cli" && typeof options.stateDir === "string") {
    out.stateDir = options.stateDir;
  }
  if (getSource("grant") === "cli" && typeof options.grant === "string") {
    out.grant = options.grant;
  }
  if (getSource("checkpointToken") === "cli" && typeof options.checkpointToken === "string") {
    out.checkpointToken = options.checkpointToken;
  }
  if (getSource("logDir") === "cli" && typeof options.logDir === "string") {
    out.logDir = options.logDir;
  }
  if (getSource("logName") === "cli" && typeof options.logName === "string") {
    out.logName = options.logName;
  }
  if (getSource("logLevel") === "cli" && typeof options.logLevel === "string") {
    out.logLevel = options.logLevel;
  }
  if (getSource("fallbackUrl") === "cli" && Array.isArray(options.fallbackUrl)) {
    out.fallbackUrls = options.fallbackUrl as string[];
  }
  if (getSource("requireAttestation") === "cli") {
    out.requireAttestation = options.requireAttestation === true;
  }
  if (getSource("expectNodeId") === "cli" && typeof options.expectNodeId === "string") {
    out.expectNodeId = options.expectNodeId;
  }
  return out;
}

/** Early argv peek so file/env can seed Commander defaults before parse. */
export function peekConfigPath(argv: string[] = process.argv): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--config") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new Error("--config requires a path");
      }
      return value;
    }
    if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length);
      if (value.length === 0) {
        throw new Error("--config requires a path");
      }
      return value;
    }
  }
  return undefined;
}

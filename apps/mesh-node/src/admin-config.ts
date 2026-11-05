/**
 * The admin console's settings. They come from the environment only: the
 * password is a secret, and the YAML file is a lower-trust source than the
 * operator's own environment (ADR 0027), so none of this is accepted there or
 * as a flag that would show in `ps`.
 */
import type { RemoteTargetConfig } from "@mesh/admin-http";
import { DEFAULT_RETENTION, type RetentionPolicy } from "@mesh/metrics";

export const DEFAULT_ADMIN_HOST = "127.0.0.1";
export const DEFAULT_ADMIN_PORT = 8790;
export const MIN_ADMIN_PASSWORD_CHARS = 12;

export interface AdminConfig {
  password: string;
  host: string;
  port: number;
  retention: RetentionPolicy;
  targets: RemoteTargetConfig[];
  /** Whether the console may create cli-agent agents, which run tools. */
  allowCliAgent: boolean;
  traceUrlTemplate?: string;
  consoleDir?: string;
}

function positiveInt(name: string, raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be a whole number from 1 to ${max}; got "${raw}"`);
  }
  return value;
}

/** `name=value,name=value`, as MESH_ADMIN_TARGETS and its passwords are written. */
function pairs(name: string, raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of (raw ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    const at = entry.indexOf("=");
    if (at <= 0 || at === entry.length - 1) {
      throw new Error(`${name} entries look like name=value; got "${entry}"`);
    }
    out.set(entry.slice(0, at).trim(), entry.slice(at + 1).trim());
  }
  return out;
}

/**
 * Null when MESH_ADMIN_PASSWORD is unset: the console is off unless an
 * operator chose a password for it. Every variable is read before deciding,
 * so a typo in one is reported even while the console is off.
 */
export function readAdminEnv(env: NodeJS.ProcessEnv = process.env): AdminConfig | null {
  const password = env.MESH_ADMIN_PASSWORD;
  const host = env.MESH_ADMIN_HOST;
  const port = env.MESH_ADMIN_PORT;
  const retentionDays = env.MESH_ADMIN_RETENTION_DAYS;
  const chunkDays = env.MESH_ADMIN_CHUNK_DAYS;
  const archiveChunks = env.MESH_ADMIN_ARCHIVE_CHUNKS;
  const targets = env.MESH_ADMIN_TARGETS;
  const targetPasswords = env.MESH_ADMIN_TARGET_PASSWORDS;
  const allowCliAgent = env.MESH_ADMIN_ALLOW_CLI_AGENT;
  const traceUrl = env.MESH_ADMIN_TRACE_URL;
  const consoleDir = env.MESH_ADMIN_CONSOLE_DIR;

  const retention: RetentionPolicy = {
    retentionDays: positiveInt("MESH_ADMIN_RETENTION_DAYS", retentionDays, DEFAULT_RETENTION.retentionDays, 3_650),
    chunkDays: positiveInt("MESH_ADMIN_CHUNK_DAYS", chunkDays, DEFAULT_RETENTION.chunkDays, 365),
    archiveChunks: positiveInt("MESH_ADMIN_ARCHIVE_CHUNKS", archiveChunks, DEFAULT_RETENTION.archiveChunks, 10_000),
  };
  const urls = pairs("MESH_ADMIN_TARGETS", targets);
  const secrets = pairs("MESH_ADMIN_TARGET_PASSWORDS", targetPasswords);
  const remoteTargets: RemoteTargetConfig[] = [...urls].map(([name, url]) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      throw new Error(`MESH_ADMIN_TARGETS: "${name}" may use letters, digits, dots, dashes and underscores`);
    }
    try {
      new URL(url);
    } catch {
      throw new Error(`MESH_ADMIN_TARGETS: "${url}" is not a URL`);
    }
    const secret = secrets.get(name);
    if (secret === undefined) {
      throw new Error(`MESH_ADMIN_TARGET_PASSWORDS has no password for target "${name}"`);
    }
    return { name, url, password: secret };
  });
  if (traceUrl !== undefined && traceUrl !== "" && !traceUrl.includes("{requestId}")) {
    throw new Error("MESH_ADMIN_TRACE_URL must contain {requestId}");
  }

  if (password === undefined || password === "") return null;
  if (password.length < MIN_ADMIN_PASSWORD_CHARS) {
    throw new Error(`MESH_ADMIN_PASSWORD must be at least ${MIN_ADMIN_PASSWORD_CHARS} characters`);
  }
  return {
    password,
    host: host === undefined || host === "" ? DEFAULT_ADMIN_HOST : host,
    port: port === undefined || port === "" ? DEFAULT_ADMIN_PORT : positiveInt("MESH_ADMIN_PORT", port, DEFAULT_ADMIN_PORT, 65_535),
    retention,
    targets: remoteTargets,
    allowCliAgent: allowCliAgent === "1",
    ...(traceUrl === undefined || traceUrl === "" ? {} : { traceUrlTemplate: traceUrl }),
    ...(consoleDir === undefined || consoleDir === "" ? {} : { consoleDir }),
  };
}

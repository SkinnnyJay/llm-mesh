/** What the admin console's effective-config view shows, and where each value came from. */
import { readFile } from "node:fs/promises";
import type { ConfigEntry } from "@mesh/admin-http";
import type { MergedNodeConfig, NodeConfigOverlay } from "./config-shape.js";

/** Settings whose value is a secret: the console says whether they are set, never what they are. */
const SECRET_KEYS = new Set(["checkpointToken"]);

export interface ConfigLayers {
  merged: MergedNodeConfig;
  fromCli: NodeConfigOverlay;
  fromEnv: NodeConfigOverlay;
  /** Only its keys are read. */
  fromFile: object;
}

export function describeConfig(layers: ConfigLayers, env: NodeJS.ProcessEnv = process.env): ConfigEntry[] {
  const entries: ConfigEntry[] = Object.entries(layers.merged)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => {
      const source: ConfigEntry["source"] =
        key in layers.fromCli ? "cli" : key in layers.fromEnv ? "env" : key in layers.fromFile ? "file" : "default";
      const secret = SECRET_KEYS.has(key);
      return {
        key,
        value: secret ? (value === undefined ? "unset" : "set") : value,
        source,
        ...(secret ? { secret: true } : {}),
      };
    });
  entries.push({
    key: "MESH_ADMIN_PASSWORD",
    value: env.MESH_ADMIN_PASSWORD === undefined || env.MESH_ADMIN_PASSWORD === "" ? "unset" : "set",
    source: "env",
    secret: true,
  });
  return entries;
}

/** The release this checkout is, from the root package.json beside the build. */
export async function meshVersion(): Promise<string> {
  try {
    const raw = await readFile(new URL("../../../package.json", import.meta.url), "utf8");
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === "string" ? version : "dev";
  } catch {
    return "dev";
  }
}

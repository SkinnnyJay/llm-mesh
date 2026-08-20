import path from "node:path";

/**
 * Loads `.env` from the working directory when it exists. Variables already
 * present in the real environment win over the file.
 *
 * Everything `start` needs is resolved from there by the merge layer
 * (presentNodeEnvOverrides in file-config.ts), which is the single place that
 * decides env precedence. This module deliberately no longer mirrors those
 * variables into commander defaults: that second representation was inert for
 * `start` — pickNodeCliOverrides forwards only values whose source is "cli" —
 * and it was how MESH_CHECKPOINT_TOKEN ended up in `--help` output.
 */
export function loadMeshEnv(cwd: string = process.cwd()): void {
  try {
    process.loadEnvFile(path.join(cwd, ".env"));
  } catch {
    // No readable .env is the normal case; built-in defaults still apply.
  }
}

function splitList(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * `doctor` is the one command that does not go through mergeNodeConfig, so it
 * reads the single variable it needs directly.
 */
export function doctorEnvDefaults(env: NodeJS.ProcessEnv = process.env): {
  allowedIssuers: string[];
} {
  return { allowedIssuers: splitList(env.MESH_ALLOWED_ISSUERS) };
}

import path from "node:path";

/**
 * Loads `.env` from the working directory when it exists. Variables already
 * present in the real environment win over the file.
 *
 * Reading them is all this module does. `presentNodeEnvOverrides` in
 * file-config.ts is the single place that decides env precedence — mirroring
 * the same variables into Commander defaults would be a second, competing
 * representation, and it puts secrets like MESH_CHECKPOINT_TOKEN into `--help`.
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
  grantRoots: string[];
} {
  return {
    allowedIssuers: splitList(env.MESH_ALLOWED_ISSUERS),
    grantRoots: splitList(env.MESH_GRANT_ROOTS),
  };
}

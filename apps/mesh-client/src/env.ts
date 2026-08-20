import path from "node:path";

/**
 * Loads `.env` from the working directory when it exists. Variables already
 * present in the real environment win over the file, and everything else is
 * resolved by the merge layer in file-config.ts (presentClientEnvOverrides),
 * which is the single place that decides env precedence.
 */
export function loadMeshEnv(cwd: string = process.cwd()): void {
  try {
    process.loadEnvFile(path.join(cwd, ".env"));
  } catch {
    // No readable .env is the normal case; built-in defaults still apply.
  }
}

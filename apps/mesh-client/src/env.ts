import path from "node:path";

/**
 * Loads `.env` from the working directory when it exists. Variables already
 * present in the real environment win over the file, and CLI flags win over
 * both because they are applied as commander defaults.
 */
export function loadMeshEnv(cwd: string = process.cwd()): void {
  try {
    process.loadEnvFile(path.join(cwd, ".env"));
  } catch {
    // No readable .env is the normal case; built-in defaults still apply.
  }
}

export interface ClientEnvDefaults {
  url: string | undefined;
  checkpointToken: string | undefined;
  logDir: string | undefined;
  logName: string | undefined;
  logLevel: string | undefined;
}

/** Values the mesh-client CLI uses as option defaults. */
export function clientEnvDefaults(
  env: NodeJS.ProcessEnv = process.env,
): ClientEnvDefaults {
  return {
    url: env.MESH_NODE_URL,
    checkpointToken: env.MESH_CHECKPOINT_TOKEN,
    logDir: env.MESH_LOG_DIR,
    logName: env.MESH_LOG_NAME,
    logLevel: env.MESH_LOG_LEVEL,
  };
}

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

export interface NodeEnvDefaults {
  host: string;
  port: string;
  dataDir: string;
  ollamaUrl: string;
  ollamaModel: string;
  logDir: string | undefined;
  logName: string | undefined;
  logLevel: string | undefined;
}

/** Values the mesh-node CLI uses as option defaults. */
export function nodeEnvDefaults(
  env: NodeJS.ProcessEnv = process.env,
): NodeEnvDefaults {
  return {
    host: env.MESH_NODE_HOST ?? "127.0.0.1",
    port: env.MESH_NODE_PORT ?? "8787",
    dataDir: env.MESH_DATA_DIR ?? "./.mesh-data",
    ollamaUrl: env.MESH_OLLAMA_URL ?? "http://127.0.0.1:11434",
    ollamaModel: env.MESH_OLLAMA_MODEL ?? "llama3.2",
    logDir: env.MESH_LOG_DIR,
    logName: env.MESH_LOG_NAME,
    logLevel: env.MESH_LOG_LEVEL,
  };
}

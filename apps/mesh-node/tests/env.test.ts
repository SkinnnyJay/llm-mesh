import { describe, expect, it } from "vitest";
import { nodeEnvDefaults } from "../src/env.js";

describe("nodeEnvDefaults", () => {
  it("falls back to built-in defaults with an empty environment", () => {
    expect(nodeEnvDefaults({})).toEqual({
      host: "127.0.0.1",
      port: "8787",
      dataDir: "./.mesh-data",
      ollamaUrl: "http://127.0.0.1:11434",
      logDir: undefined,
      logName: undefined,
      logLevel: undefined,
    });
  });

  it("reads every documented MESH_* variable", () => {
    expect(
      nodeEnvDefaults({
        MESH_NODE_HOST: "0.0.0.0",
        MESH_NODE_PORT: "9000",
        MESH_DATA_DIR: "/tmp/mesh",
        MESH_OLLAMA_URL: "http://ollama.local:11434",
        MESH_LOG_DIR: ".logs",
        MESH_LOG_NAME: "node-a",
        MESH_LOG_LEVEL: "debug",
      }),
    ).toEqual({
      host: "0.0.0.0",
      port: "9000",
      dataDir: "/tmp/mesh",
      ollamaUrl: "http://ollama.local:11434",
      logDir: ".logs",
      logName: "node-a",
      logLevel: "debug",
    });
  });

  it("leaves file logging off when MESH_LOG_DIR is absent", () => {
    expect(nodeEnvDefaults({ MESH_LOG_LEVEL: "debug" }).logDir).toBeUndefined();
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { nodeEnvDefaults } from "../src/env.js";
import { StartNodeOptionsSchema } from "../src/start.js";

describe("nodeEnvDefaults", () => {
  it("falls back to built-in defaults with an empty environment", () => {
    expect(nodeEnvDefaults({})).toEqual({
      host: "127.0.0.1",
      port: "8787",
      dataDir: "./.mesh-data",
      ollamaUrl: "http://127.0.0.1:11434",
      ollamaModel: "llama3.2",
      allowedPeers: [],
      autoNat: false,
      dcutr: false,
      dht: false,
      bootstrapPeers: [],
      nostrRelays: [],
      allowedIssuers: [],
      requireAllowedIssuers: false,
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
        MESH_OLLAMA_MODEL: "qwen3",
        MESH_ALLOWED_PEERS: "12D3KooWA, 12D3KooWB",
        MESH_AUTONAT: "1",
        MESH_DCUTR: "1",
        MESH_DHT: "1",
        MESH_BOOTSTRAP_PEERS: "/ip4/10.0.0.4/tcp/4001/p2p/12D3KooWA, /ip4/10.0.0.5/tcp/4001/p2p/12D3KooWB",
        MESH_NOSTR_RELAYS: "wss://relay-a.example, wss://relay-b.example",
        MESH_ALLOWED_ISSUERS: "node_a, node_b",
        MESH_REQUIRE_CHECKPOINT_ISSUERS: "1",
        MESH_LOG_DIR: ".logs",
        MESH_LOG_NAME: "node-a",
        MESH_LOG_LEVEL: "debug",
      }),
    ).toEqual({
      host: "0.0.0.0",
      port: "9000",
      dataDir: "/tmp/mesh",
      ollamaUrl: "http://ollama.local:11434",
      ollamaModel: "qwen3",
      allowedPeers: ["12D3KooWA", "12D3KooWB"],
      autoNat: true,
      dcutr: true,
      dht: true,
      bootstrapPeers: [
        "/ip4/10.0.0.4/tcp/4001/p2p/12D3KooWA",
        "/ip4/10.0.0.5/tcp/4001/p2p/12D3KooWB",
      ],
      nostrRelays: ["wss://relay-a.example", "wss://relay-b.example"],
      allowedIssuers: ["node_a", "node_b"],
      requireAllowedIssuers: true,
      logDir: ".logs",
      logName: "node-a",
      logLevel: "debug",
    });
  });

  it("leaves file logging off when MESH_LOG_DIR is absent", () => {
    expect(nodeEnvDefaults({ MESH_LOG_LEVEL: "debug" }).logDir).toBeUndefined();
  });
});

describe("StartNodeOptionsSchema env independence", () => {
  const original = process.env.MESH_OLLAMA_MODEL;
  afterEach(() => {
    if (original === undefined) delete process.env.MESH_OLLAMA_MODEL;
    else process.env.MESH_OLLAMA_MODEL = original;
  });

  // Schema defaults are frozen when the module is imported, which happens
  // before the CLI loads `.env`. Reading MESH_* here would silently drop any
  // value that only exists in the `.env` file, so env resolution belongs in
  // `nodeEnvDefaults` and the schema default must stay a constant.
  it("uses a constant model default instead of reading the environment", () => {
    process.env.MESH_OLLAMA_MODEL = "should-be-ignored-by-the-schema";

    expect(StartNodeOptionsSchema.parse({ dataDir: "./x" }).model).toBe("llama3.2");
  });
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NODE_BUILTINS,
  loadMeshNodeFileConfig,
  mergeNodeConfig,
  parseMeshNodeYaml,
  presentNodeEnvOverrides,
} from "../src/file-config.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mesh-node-cfg-"));
  dirs.push(dir);
  return dir;
}

describe("parseMeshNodeYaml", () => {
  it("accepts curated keys including peers and log knobs", () => {
    const parsed = parseMeshNodeYaml(`
# comment ok
host: 0.0.0.0
port: 9999
peers:
  - baseUrl: http://127.0.0.1:8790
    trustProfile: owned
logDir: .logs
logName: gateway
logLevel: debug
`);
    expect(parsed.port).toBe(9999);
    expect(parsed.peers).toEqual([
      { baseUrl: "http://127.0.0.1:8790", trustProfile: "owned" },
    ]);
    expect(parsed.logLevel).toBe("debug");
  });

  it("rejects unknown keys", () => {
    expect(() => parseMeshNodeYaml("browsePeers: true\n")).toThrow(/unrecognized|browsePeers/i);
  });

  it("rejects checkpointToken with the env/argv guidance message", () => {
    expect(() => parseMeshNodeYaml("checkpointToken: secret\n")).toThrow(
      /checkpointToken cannot be set from config; use MESH_CHECKPOINT_TOKEN or --checkpoint-token/,
    );
  });

  it("rejects unsafe flag-only keys", () => {
    expect(() => parseMeshNodeYaml("insecure: true\n")).toThrow(/insecure/);
    expect(() => parseMeshNodeYaml("allowOpenRehydrate: true\n")).toThrow(/allowOpenRehydrate/);
    expect(() => parseMeshNodeYaml("allowOpenCheckpoints: true\n")).toThrow(
      /allowOpenCheckpoints/,
    );
    expect(() => parseMeshNodeYaml("allowCliAgentPublic: true\n")).toThrow(/allowCliAgentPublic/);
  });

  it("rejects multi-document YAML", () => {
    expect(() => parseMeshNodeYaml("host: a\n---\nhost: b\n")).toThrow(/single YAML document/);
  });

  it("rejects !!js-style tags", () => {
    expect(() =>
      parseMeshNodeYaml('host: !!js/undefined "x"\n'),
    ).toThrow(/tag|unresolved|unknown/i);
  });
});

describe("loadMeshNodeFileConfig", () => {
  it("returns empty value when default file is missing", async () => {
    const cwd = await tempDir();
    const loaded = await loadMeshNodeFileConfig({ cwd });
    expect(loaded.path).toBeUndefined();
    expect(loaded.value).toEqual({});
  });

  it("loads the first default mesh-node.yaml", async () => {
    const cwd = await tempDir();
    await writeFile(path.join(cwd, "mesh-node.yaml"), "port: 7777\n", "utf8");
    const loaded = await loadMeshNodeFileConfig({ cwd });
    expect(loaded.path).toBe(path.join(cwd, "mesh-node.yaml"));
    expect(loaded.value.port).toBe(7777);
  });

  it("errors when --config path is missing", async () => {
    const cwd = await tempDir();
    await expect(
      loadMeshNodeFileConfig({ cwd, configPath: "missing.yaml" }),
    ).rejects.toThrow(/config file not found/);
  });
});

describe("presentNodeEnvOverrides", () => {
  it("returns {} for an empty environment", () => {
    expect(presentNodeEnvOverrides({})).toEqual({});
  });

  it("includes only keys whose MESH_* var is present", () => {
    expect(
      presentNodeEnvOverrides({
        MESH_NODE_PORT: "9000",
        MESH_DHT: "1",
        MESH_ALLOWED_PEERS: "a, b",
      }),
    ).toEqual({
      port: "9000",
      dht: true,
      allowedPeers: ["a", "b"],
    });
  });
});

describe("mergeNodeConfig", () => {
  it("lets YAML port win when MESH_NODE_PORT is unset", () => {
    const merged = mergeNodeConfig({
      builtIns: NODE_BUILTINS,
      fromFile: { port: 9999 },
      fromEnvPresent: presentNodeEnvOverrides({}),
      fromCli: {},
    });
    expect(merged.port).toBe("9999");
  });

  it("lets present MESH_NODE_PORT beat YAML", () => {
    const merged = mergeNodeConfig({
      builtIns: NODE_BUILTINS,
      fromFile: { port: 9999 },
      fromEnvPresent: presentNodeEnvOverrides({ MESH_NODE_PORT: "9000" }),
      fromCli: {},
    });
    expect(merged.port).toBe("9000");
  });

  it("does not wipe YAML arrays with empty env fallbacks", () => {
    const merged = mergeNodeConfig({
      builtIns: NODE_BUILTINS,
      fromFile: {
        allowedPeers: ["/ip4/1.2.3.4/tcp/1"],
        bootstrapPeers: ["/ip4/1.2.3.4/tcp/2"],
        nostrRelays: ["wss://relay.example"],
      },
      fromEnvPresent: presentNodeEnvOverrides({}),
      fromCli: {},
    });
    expect(merged.allowedPeers).toEqual(["/ip4/1.2.3.4/tcp/1"]);
    expect(merged.bootstrapPeers).toEqual(["/ip4/1.2.3.4/tcp/2"]);
    expect(merged.nostrRelays).toEqual(["wss://relay.example"]);
  });

  it("lets argv-sourced port beat YAML and env", () => {
    const merged = mergeNodeConfig({
      builtIns: NODE_BUILTINS,
      fromFile: { port: 9999 },
      fromEnvPresent: presentNodeEnvOverrides({ MESH_NODE_PORT: "9000" }),
      fromCli: { port: "1" },
    });
    expect(merged.port).toBe("1");
  });

  it("keeps YAML boolean when Commander default is not cli-sourced", () => {
    const merged = mergeNodeConfig({
      builtIns: NODE_BUILTINS,
      fromFile: { dht: true },
      fromEnvPresent: presentNodeEnvOverrides({}),
      fromCli: {},
    });
    expect(merged.dht).toBe(true);
  });

  it("replaces file peers when CLI peers are present", () => {
    const merged = mergeNodeConfig({
      builtIns: NODE_BUILTINS,
      fromFile: {
        peers: [{ baseUrl: "http://file", trustProfile: "owned" }],
      },
      fromEnvPresent: {},
      fromCli: {
        peers: [{ baseUrl: "http://cli", trustProfile: "public" }],
      },
    });
    expect(merged.peers).toEqual([{ baseUrl: "http://cli", trustProfile: "public" }]);
  });

  it("uses file peers when CLI peers are absent", () => {
    const merged = mergeNodeConfig({
      builtIns: NODE_BUILTINS,
      fromFile: {
        peers: [{ baseUrl: "http://file", trustProfile: "owned" }],
      },
      fromEnvPresent: {},
      fromCli: {},
    });
    expect(merged.peers).toEqual([{ baseUrl: "http://file", trustProfile: "owned" }]);
  });

  it("lets argv checkpointToken apply without a file key", () => {
    const merged = mergeNodeConfig({
      builtIns: NODE_BUILTINS,
      fromFile: {},
      fromEnvPresent: {},
      fromCli: { checkpointToken: "from-argv" },
    });
    expect(merged.checkpointToken).toBe("from-argv");
  });

  it("lets CLI list replace env list (no env contamination in fromCli)", () => {
    const merged = mergeNodeConfig({
      builtIns: NODE_BUILTINS,
      fromFile: {},
      fromEnvPresent: presentNodeEnvOverrides({
        MESH_NOSTR_RELAYS: "wss://env.example",
      }),
      fromCli: { nostrRelays: ["wss://cli.example"] },
    });
    expect(merged.nostrRelays).toEqual(["wss://cli.example"]);
  });
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLIENT_BUILTINS,
  loadMeshClientFileConfig,
  mergeClientConfig,
  parseMeshClientYaml,
  peekConfigPath,
  presentClientEnvOverrides,
} from "../src/file-config.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mesh-client-cfg-"));
  dirs.push(dir);
  return dir;
}

describe("parseMeshClientYaml", () => {
  it("accepts the curated allowlist", () => {
    expect(
      parseMeshClientYaml(`
url: http://127.0.0.1:8787
fallbackUrls:
  - http://127.0.0.1:8790
stateDir: ./.mesh-client-state
logLevel: info
`),
    ).toMatchObject({
      url: "http://127.0.0.1:8787",
      fallbackUrls: ["http://127.0.0.1:8790"],
      stateDir: "./.mesh-client-state",
      logLevel: "info",
    });
  });

  it("rejects checkpointToken and unknown keys", () => {
    expect(() => parseMeshClientYaml("checkpointToken: x\n")).toThrow(
      /checkpointToken cannot be set from config/,
    );
    expect(() => parseMeshClientYaml("message: hi\n")).toThrow(/unrecognized|message/i);
  });
});

describe("mergeClientConfig", () => {
  it("lets present MESH_NODE_URL beat YAML url", () => {
    const merged = mergeClientConfig({
      builtIns: CLIENT_BUILTINS,
      fromFile: { url: "http://file" },
      fromEnvPresent: presentClientEnvOverrides({ MESH_NODE_URL: "http://env" }),
      fromCli: {},
    });
    expect(merged.url).toBe("http://env");
  });

  it("keeps YAML url when MESH_NODE_URL is unset", () => {
    const merged = mergeClientConfig({
      builtIns: CLIENT_BUILTINS,
      fromFile: { url: "http://file" },
      fromEnvPresent: presentClientEnvOverrides({}),
      fromCli: {},
    });
    expect(merged.url).toBe("http://file");
  });

  it("lets CLI url beat env and file", () => {
    const merged = mergeClientConfig({
      builtIns: CLIENT_BUILTINS,
      fromFile: { url: "http://file" },
      fromEnvPresent: presentClientEnvOverrides({ MESH_NODE_URL: "http://env" }),
      fromCli: { url: "http://cli" },
    });
    expect(merged.url).toBe("http://cli");
  });

  it("lets present MESH_REQUIRE_ATTESTATION=1 beat YAML requireAttestation: false", () => {
    const merged = mergeClientConfig({
      builtIns: CLIENT_BUILTINS,
      fromFile: { requireAttestation: false },
      fromEnvPresent: presentClientEnvOverrides({ MESH_REQUIRE_ATTESTATION: "1" }),
      fromCli: {},
    });
    expect(merged.requireAttestation).toBe(true);
  });
});

describe("loadMeshClientFileConfig", () => {
  it("loads mesh-client.yaml from cwd", async () => {
    const cwd = await tempDir();
    await writeFile(path.join(cwd, "mesh-client.yaml"), "url: http://from-file\n", "utf8");
    const loaded = await loadMeshClientFileConfig({ cwd });
    expect(loaded.value.url).toBe("http://from-file");
  });
});

describe("peekConfigPath", () => {
  it("reads space and equals forms", () => {
    expect(peekConfigPath(["node", "cli", "--config", "a.yaml"])).toBe("a.yaml");
    expect(peekConfigPath(["node", "cli", "--config=b.yaml"])).toBe("b.yaml");
    expect(peekConfigPath(["node", "cli", "ping"])).toBeUndefined();
  });

  it("rejects !!js-style tags in client YAML", () => {
    expect(() => parseMeshClientYaml('url: !!js/undefined "x"\n')).toThrow(
      /tag|unresolved|unknown/i,
    );
  });
});

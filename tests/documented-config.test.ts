import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MeshClientFileConfigSchema,
  parseMeshClientYaml,
  presentClientEnvOverrides,
} from "../apps/mesh-client/src/file-config.js";
import {
  MeshNodeFileConfigSchema,
  parseMeshNodeYaml,
  presentNodeEnvOverrides,
} from "../apps/mesh-node/src/file-config.js";
import { defined } from "./support/defined.js";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

const EXTRA_RUNTIME_VARS = ["MESH_OTEL_ENDPOINT", "MESH_GRANT_TTL_SECONDS"];

function recordingEnv(seen: Set<string>): NodeJS.ProcessEnv {
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key === "string" && key.startsWith("MESH_")) seen.add(key);
        return undefined;
      },
      has(_target, key) {
        if (typeof key === "string" && key.startsWith("MESH_")) seen.add(key);
        return false;
      },
    },
  ) as NodeJS.ProcessEnv;
}

async function documentedVars(): Promise<Set<string>> {
  const text = await readFile(new URL("../.env.example", import.meta.url), "utf8");
  return new Set(
    Array.from(text.matchAll(/^#?\s*(MESH_[A-Z0-9_]+)=/gm), (match) => defined(match[1])),
  );
}

describe(".env.example", () => {
  it("documents every MESH_* variable the config code reads", async () => {
    const seen = new Set<string>();
    const env = recordingEnv(seen);

    presentNodeEnvOverrides(env);
    presentClientEnvOverrides(env);
    for (const name of EXTRA_RUNTIME_VARS) seen.add(name);

    const documented = await documentedVars();

    const undocumented = [...seen].filter((name) => !documented.has(name)).sort();
    expect(undocumented, "read by the config code but missing from .env.example").toEqual([]);

    const unread = [...documented].filter((name) => !seen.has(name)).sort();
    expect(unread, "documented in .env.example but never read").toEqual([]);
  });
});

describe("example YAML configs", () => {
  it("mesh-node.example.yaml parses against the real schema", async () => {
    const text = await readFile(
      `${repoRoot}apps/mesh-node/examples/mesh-node.example.yaml`,
      "utf8",
    );

    expect(() => parseMeshNodeYaml(text)).not.toThrow();
  });

  it("mesh-client.example.yaml parses against the real schema", async () => {
    const text = await readFile(
      `${repoRoot}apps/mesh-client/examples/mesh-client.example.yaml`,
      "utf8",
    );

    expect(() => parseMeshClientYaml(text)).not.toThrow();
  });
});

const SPEC_PATH = `${repoRoot}docs/CONFIGURATION.md`;

describe("YAML config spec §4.1", () => {
  it("lists every key the node file schema accepts", async () => {
    const text = await readFile(SPEC_PATH, "utf8");
    const documented = new Set(
      Array.from(text.matchAll(/^\|\s*`([A-Za-z0-9]+)`\s*\|/gm), (match) => defined(match[1])),
    );
    const accepted = Object.keys(MeshNodeFileConfigSchema.shape);

    expect(accepted.length, "schema shape read back empty").toBeGreaterThan(20);

    const undocumented = accepted.filter((key) => !documented.has(key)).sort();
    expect(
      undocumented,
      "accepted from mesh-node.yaml but absent from the reviewed §4.1 allowlist",
    ).toEqual([]);
  });

  it("lists every key the client file schema accepts", async () => {
    const text = await readFile(SPEC_PATH, "utf8");
    const documented = new Set(
      Array.from(text.matchAll(/^\|\s*`([A-Za-z0-9]+)`\s*\|/gm), (match) => defined(match[1])),
    );
    const accepted = Object.keys(MeshClientFileConfigSchema.shape);

    expect(accepted.length, "client schema shape read back empty").toBeGreaterThan(5);

    const undocumented = accepted.filter((key) => !documented.has(key)).sort();
    expect(
      undocumented,
      "accepted from mesh-client.yaml but absent from the reviewed §4.4 allowlist",
    ).toEqual([]);
  });
});

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { defined } from "./support/defined.js";

const repoRoot = new URL("../", import.meta.url);

const LOGGER_KEYS = new Set(["logDir", "logName", "logLevel"]);

async function mergedConfigKeys(): Promise<string[]> {
  const source = await readFile(new URL("apps/mesh-node/src/config-shape.ts", repoRoot), "utf8");
  const start = source.indexOf("export interface MergedNodeConfig");
  expect(start, "MergedNodeConfig interface").toBeGreaterThan(-1);
  const body = source.slice(start, source.indexOf("}", start));
  return [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((match) => defined(match[1]));
}

async function startCallSource(): Promise<string> {
  const source = await readFile(new URL("apps/mesh-node/src/start-options.ts", repoRoot), "utf8");
  const cli = await readFile(new URL("apps/mesh-node/src/cli-start.ts", repoRoot), "utf8");
  expect(cli, "cli builds startNode's options from the merged config").toContain(
    "await startNode(toStartOptions(merged, logger))",
  );
  return source;
}

describe("transport hooks forward every argument", () => {
  it("passes each parameter of the node's rehydrate signature straight through", async () => {
    const startSource = await readFile(
      new URL("apps/mesh-node/src/checkpoint-hooks.ts", repoRoot),
      "utf8",
    );
    const types = await readFile(new URL("packages/node-core/src/types.ts", repoRoot), "utf8");

    const signature = /rehydrateCheckpoint\(\s*([^)]*)\)/.exec(types);
    expect(signature, "rehydrateCheckpoint in InProcessNode").not.toBeNull();
    const params = defined(defined(signature)[1])
      .split(",")
      .map((part) => defined(part.trim().split(/[?:]/)[0]).trim())
      .filter(Boolean);
    expect(params.length).toBeGreaterThan(1);

    const call = /getNode\(\)\.rehydrateCheckpoint\(([^)]*)\)/.exec(startSource);
    expect(call, "node rehydrateCheckpoint call in checkpoint-hooks.ts").not.toBeNull();
    for (const param of params) {
      expect(defined(call)[1], `rehydrate hook drops "${param}"`).toContain(param);
    }
  });

  it("passes each parameter of pushPeerCheckpoint straight through", async () => {
    const startSource = await readFile(
      new URL("apps/mesh-node/src/peer-hooks.ts", repoRoot),
      "utf8",
    );
    const call = /pushPeerCheckpoint:\s*\(([^)]*)\)/.exec(startSource);
    expect(call, "pushPeerCheckpoint hook in peer-hooks.ts").not.toBeNull();
    for (const param of ["checkpoint", "proof"]) {
      expect(defined(call)[1], `push hook drops "${param}"`).toContain(param);
    }
  });
});

describe("merged node config reaches the node", () => {
  it("passes every merged key to startNode, or to the logger", async () => {
    const keys = await mergedConfigKeys();
    const call = await startCallSource();

    const dropped = keys.filter((key) => !LOGGER_KEYS.has(key) && !call.includes(`merged.${key}`));

    expect(dropped, "config keys merged but never handed to the node").toEqual([]);
  });

  it("parses a plausible number of keys, so a broken parse cannot pass silently", async () => {
    const keys = await mergedConfigKeys();

    expect(keys.length).toBeGreaterThan(30);
    expect(keys).toContain("trustedGrantRoots");
    expect(keys).toContain("port");
  });

  it("keeps the logger exception list honest", async () => {
    const keys = new Set(await mergedConfigKeys());
    for (const key of LOGGER_KEYS) {
      expect(keys.has(key), `${key} is no longer a merged config key`).toBe(true);
    }
  });
});

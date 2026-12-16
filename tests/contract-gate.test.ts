import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { defined } from "./support/defined.js";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const CONTRACT_MARKERS = /describeExecutorContract|describePeerTransportContract/;
const SEARCH_ROOTS = ["packages", "adapters", "apps", "devtools"];

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`);
}

async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await walk(full)));
    else if (entry.name.endsWith(".test.ts")) found.push(full);
  }
  return found;
}

async function contractIncludePatterns(): Promise<string[]> {
  const config = await readFile(path.join(repoRoot, "vitest.config.ts"), "utf8");
  const block = /name:\s*"contract"[\s\S]*?include:\s*\[([\s\S]*?)\]/.exec(config);
  expect(block, "contract project must declare an include list").not.toBeNull();
  return Array.from(defined(defined(block)[1]).matchAll(/"([^"]+)"/g), (m) => defined(m[1]));
}

describe("contract test gate", () => {
  it("selects every file that runs a shared contract suite", async () => {
    const patterns = (await contractIncludePatterns()).map(globToRegExp);

    const consumers: string[] = [];
    for (const root of SEARCH_ROOTS) {
      for (const file of await walk(path.join(repoRoot, root))) {
        const source = await readFile(file, "utf8");
        if (CONTRACT_MARKERS.test(source)) {
          consumers.push(path.relative(repoRoot, file));
        }
      }
    }

    expect(consumers.length).toBeGreaterThan(0);

    const unselected = consumers.filter((file) => !patterns.some((pattern) => pattern.test(file)));
    expect(
      unselected,
      "these files run a contract suite but the contract project does not select them — add them to vitest.config.ts",
    ).toEqual([]);
  });
});

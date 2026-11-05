import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The `contract` vitest project is the adapter-interchangeability gate named in
 * AGENTS.md. Its `include` list is hand-maintained, so this test proves it
 * still selects every file that actually runs a shared contract suite.
 *
 * Before this existed, `test:contract` was a path glob that matched 1 of the 5
 * consumers — an adapter could break the Executor or PeerTransport contract and
 * the gate stayed green having never loaded the file.
 */
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const CONTRACT_MARKERS =
  /describeExecutorContract|describePeerTransportContract|describeMetricsStoreContract/;
const SEARCH_ROOTS = ["packages", "adapters", "apps", "devtools"];

/** Minimal glob matcher: the include patterns only ever use `*`. */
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
  return Array.from(block![1]!.matchAll(/"([^"]+)"/g), (m) => m[1]!);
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

    const unselected = consumers.filter(
      (file) => !patterns.some((pattern) => pattern.test(file)),
    );
    expect(
      unselected,
      "these files run a contract suite but the contract project does not select them — add them to vitest.config.ts",
    ).toEqual([]);
  });
});

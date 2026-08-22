import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * Every key the node's merged config carries has to reach something. The
 * `start` command once parsed `--grant-root`, validated it, merged it across
 * CLI, env and YAML — and then never passed it to `startNode`, so a node
 * launched with the flag enforced nothing and the whole feature was
 * unreachable from the binary that shipped it.
 *
 * Nothing caught that: the unit tests exercised the merge, the e2e gates
 * called `startNode()` directly, and neither crossed the seam between them.
 * This asserts on the seam itself — derived from the code, not a hand-written
 * list, so a new config key is covered the moment it exists.
 */
const repoRoot = new URL("../", import.meta.url);

/**
 * Keys the logger consumes instead of the node. They are resolved through
 * `resolveLoggerOptions` before `startNode` is called, so their absence from
 * that call is correct rather than a leak.
 */
const LOGGER_KEYS = new Set(["logDir", "logName", "logLevel"]);

async function mergedConfigKeys(): Promise<string[]> {
  const source = await readFile(
    new URL("apps/mesh-node/src/config-shape.ts", repoRoot),
    "utf8",
  );
  const start = source.indexOf("export interface MergedNodeConfig");
  expect(start, "MergedNodeConfig interface").toBeGreaterThan(-1);
  const body = source.slice(start, source.indexOf("}", start));
  return [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((match) => match[1]!);
}

async function startCallSource(): Promise<string> {
  const source = await readFile(
    new URL("apps/mesh-node/src/cli.ts", repoRoot),
    "utf8",
  );
  const start = source.indexOf("await startNode({");
  expect(start, "startNode call in cli.ts").toBeGreaterThan(-1);
  // Far enough to cover the whole options object; the assertions below only
  // ask whether a name appears, so overshooting is harmless.
  return source.slice(start, start + 6_000);
}

describe("merged node config reaches the node", () => {
  it("passes every merged key to startNode, or to the logger", async () => {
    const keys = await mergedConfigKeys();
    const call = await startCallSource();

    const dropped = keys.filter(
      (key) => !LOGGER_KEYS.has(key) && !call.includes(`merged.${key}`),
    );

    expect(dropped, "config keys merged but never handed to the node").toEqual([]);
  });

  it("parses a plausible number of keys, so a broken parse cannot pass silently", async () => {
    // Without this the first assertion would pass by examining nothing at all
    // the moment the interface is renamed or reformatted.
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

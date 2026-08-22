import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { pickNodeCliOverrides } from "../src/file-config.js";

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const nodeCli = path.join(repoRoot, "apps/mesh-node/dist/cli.js");

/**
 * `pickNodeCliOverrides` is a flat table of ~60 hand-written entries mapping
 * Commander option names to merge keys. Nothing links it to the option list it
 * mirrors, so adding a flag and forgetting to wire it here compiles, runs, and
 * silently ignores the operator — the flag parses, and its value is dropped on
 * the way into the merged config.
 *
 * Asking the built binary for its own flags keeps the two in step without
 * re-declaring the list a third time.
 */

/** Flags that are deliberately not merge keys, with the reason each is exempt. */
const NOT_MERGED = new Map<string, string>([
  ["config", "selects which YAML file to load; it is not itself config"],
  ["help", "Commander built-in"],
  ["version", "Commander built-in"],
]);

/**
 * Options that validate their own value and drop anything unrecognised, so the
 * generic probe below would look like a missing mapping.
 */
const PROBE_OVERRIDES: Record<string, unknown> = {
  executor: "ollama",
  transport: "libp2p",
};

const PROBE = ["probe"];

/** Commander's kebab-case → camelCase attribute rule. */
function attributeName(flag: string): string {
  return flag.replace(/^--/, "").replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

let flags: string[] = [];

beforeAll(async () => {
  const { stdout } = await run(process.execPath, [nodeCli, "start", "--help"]);
  flags = [...new Set(stdout.match(/^\s{2}(--[a-z0-9-]+)/gm)?.map((m) => m.trim()) ?? [])];
  // Printing help costs seconds: the CLI imports every adapter eagerly.
}, 30_000);

describe("mesh-node start flags", () => {
  it("finds the flag list (guards the parse itself)", () => {
    // If the help format ever changes shape, the case below would pass
    // vacuously on an empty list.
    expect(flags.length).toBeGreaterThanOrEqual(40);
    expect(flags).toContain("--port");
  });

  it("each reach the merged config, or are listed as deliberately exempt", () => {
    const unwired = flags.filter((flag) => {
      const name = attributeName(flag);
      if (NOT_MERGED.has(name)) return false;
      const overlay = pickNodeCliOverrides(
        (candidate) => (candidate === name ? "cli" : "default"),
        { [name]: PROBE_OVERRIDES[name] ?? PROBE },
      );
      return Object.keys(overlay).length === 0;
    });

    expect(unwired).toEqual([]);
  });

  it("ignore values that did not come from the command line", () => {
    // Commander reports a default-valued option as source "default". Treating
    // that as an override would let a built-in silently outrank the YAML file.
    const overlay = pickNodeCliOverrides(() => "default", { port: "9999", host: "0.0.0.0" });

    expect(overlay).toEqual({});
  });
});

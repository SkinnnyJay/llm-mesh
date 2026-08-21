import { describe, expect, it } from "vitest";
import { NODE_BUILTINS } from "../src/file-config.js";
import { StartNodeOptionsSchema } from "../src/options.js";

/**
 * The same 30 defaults are declared twice: once as Zod `.default(...)` on the
 * option schema that `startNode` validates against, and once in NODE_BUILTINS,
 * the bottom layer of the config merge. Nothing links them, so changing one
 * leaves the merged config disagreeing with what actually gets validated —
 * silently, because both sides still parse.
 *
 * Six numeric fields are carried as strings through the merge (see
 * STRINGIFIED_NODE_FILE_KEYS), so the comparison is on value, not type.
 */
// dataDir is the one option with no default — the operator must choose where
// state lives. Anything else the schema fills in is a default under test.
const parsed = StartNodeOptionsSchema.parse({
  dataDir: NODE_BUILTINS.dataDir,
}) as Record<string, unknown>;
const builtins = NODE_BUILTINS as unknown as Record<string, unknown>;

function comparable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(comparable);
  return typeof value === "number" ? String(value) : value;
}

describe("mesh-node config defaults", () => {
  it("agree between the option schema and NODE_BUILTINS", () => {
    const shared = Object.keys(builtins).filter((key) => key in parsed);
    const disagreements = shared
      .filter((key) => {
        const a = JSON.stringify(comparable(parsed[key]));
        const b = JSON.stringify(comparable(builtins[key]));
        return a !== b;
      })
      .map((key) => `${key}: schema=${JSON.stringify(parsed[key])} builtin=${JSON.stringify(builtins[key])}`);

    expect(disagreements).toEqual([]);
  });

  it("covers enough fields to be worth asserting", () => {
    // Guards the test itself: if the key sets stop overlapping, the case above
    // passes vacuously.
    const shared = Object.keys(builtins).filter((key) => key in parsed);

    expect(shared.length).toBeGreaterThanOrEqual(25);
  });
});

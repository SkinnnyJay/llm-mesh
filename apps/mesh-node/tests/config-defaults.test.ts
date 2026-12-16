import { describe, expect, it } from "vitest";
import { NODE_BUILTINS } from "../src/file-config.js";
import { StartNodeOptionsSchema } from "../src/options.js";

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
      .map(
        (key) =>
          `${key}: schema=${JSON.stringify(parsed[key])} builtin=${JSON.stringify(builtins[key])}`,
      );

    expect(disagreements).toEqual([]);
  });

  it("covers enough fields to be worth asserting", () => {
    const shared = Object.keys(builtins).filter((key) => key in parsed);

    expect(shared.length).toBeGreaterThanOrEqual(25);
  });
});

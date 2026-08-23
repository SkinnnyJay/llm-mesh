import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { defineStartCommand } from "../src/cli-flags.js";
import { pickNodeCliOverrides } from "../src/config-cli.js";

/**
 * `pickNodeCliOverrides` is a flat table of ~60 hand-written entries mapping
 * Commander option names to merge keys. Nothing links it to the option list it
 * mirrors, so adding a flag and forgetting to wire it here compiles, runs, and
 * silently ignores the operator — the flag parses, and its value is dropped on
 * the way into the merged config.
 *
 * Reading the declarations Commander itself holds keeps the two in step
 * without re-declaring the list a third time.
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

/**
 * Flag as the operator types it, paired with the property name Commander will
 * hand the action. Asking Commander for the second rather than deriving it
 * keeps this from drifting off its kebab-case rule.
 */
const flags = defineStartCommand(new Command()).options.map((option) => ({
  flag: option.long ?? option.short ?? "",
  name: option.attributeName(),
}));

describe("mesh-node start flags", () => {
  it("finds the flag list (guards the read itself)", () => {
    // Without this the case below would pass vacuously on an empty list.
    expect(flags.length).toBeGreaterThanOrEqual(40);
    expect(flags.map((option) => option.flag)).toContain("--port");
  });

  it("each reach the merged config, or are listed as deliberately exempt", () => {
    const unwired = flags
      .filter(({ name }) => !NOT_MERGED.has(name))
      .filter(({ name }) => {
        const overlay = pickNodeCliOverrides(
          (candidate) => (candidate === name ? "cli" : "default"),
          { [name]: PROBE_OVERRIDES[name] ?? PROBE },
        );
        return Object.keys(overlay).length === 0;
      })
      .map(({ flag }) => flag);

    expect(unwired).toEqual([]);
  });

  it("ignore values that did not come from the command line", () => {
    // Commander reports a default-valued option as source "default". Treating
    // that as an override would let a built-in silently outrank the YAML file.
    const overlay = pickNodeCliOverrides(() => "default", { port: "9999", host: "0.0.0.0" });

    expect(overlay).toEqual({});
  });
});

describe("repeatable --executor", () => {
  const fromCli = (executor: unknown) =>
    pickNodeCliOverrides((name) => (name === "executor" ? "cli" : undefined), {
      executor,
    });

  it("carries several kinds through to the merge", () => {
    // A guard written for a single name silently discarded every list, so a
    // node started with two executors quietly ran one.
    expect(fromCli(["fake", "cli-agent"])).toEqual({ executor: ["fake", "cli-agent"] });
  });

  it("still accepts one kind", () => {
    expect(fromCli(["ollama"])).toEqual({ executor: ["ollama"] });
  });

  it("drops the whole value when any name is unknown", () => {
    // Partially honouring a mistyped list would start a node the operator did
    // not ask for.
    expect(fromCli(["fake", "nope"])).toEqual({});
    expect(fromCli([])).toEqual({});
  });
});

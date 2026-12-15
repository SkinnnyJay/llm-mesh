import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { defineStartCommand } from "../src/cli-flags.js";
import { pickNodeCliOverrides } from "../src/config-cli.js";

const NOT_MERGED = new Map<string, string>([
  ["config", "selects which YAML file to load; it is not itself config"],
  ["help", "Commander built-in"],
  ["version", "Commander built-in"],
]);

const PROBE_OVERRIDES: Record<string, unknown> = {
  executor: "ollama",
  transport: "libp2p",
};

const PROBE = ["probe"];

const flags = defineStartCommand(new Command()).options.map((option) => ({
  flag: option.long ?? option.short ?? "",
  name: option.attributeName(),
}));

describe("mesh-node start flags", () => {
  it("finds the flag list (guards the read itself)", () => {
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
    expect(fromCli(["fake", "cli-agent"])).toEqual({ executor: ["fake", "cli-agent"] });
  });

  it("still accepts one kind", () => {
    expect(fromCli(["ollama"])).toEqual({ executor: ["ollama"] });
  });

  it("drops the whole value when any name is unknown", () => {
    expect(fromCli(["fake", "nope"])).toEqual({});
    expect(fromCli([])).toEqual({});
  });
});

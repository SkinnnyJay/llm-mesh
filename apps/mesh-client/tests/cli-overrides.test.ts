import { describe, expect, it } from "vitest";
import { peekConfigPath, pickClientCliOverrides } from "../src/file-config.js";

/**
 * `pickClientCliOverrides` is the only path by which a command-line flag
 * reaches the merged client config. A mapping dropped here does not fail — the
 * flag still parses, and the operator's value is silently replaced by whatever
 * the YAML file or a built-in says.
 */

/** Every flag this layer forwards, with the merge key it must land under. */
const STRING_MAPPINGS: ReadonlyArray<readonly [cli: string, key: string]> = [
  ["url", "url"],
  ["stateDir", "stateDir"],
  ["checkpointToken", "checkpointToken"],
  ["logDir", "logDir"],
  ["logName", "logName"],
  ["logLevel", "logLevel"],
  ["expectNodeId", "expectNodeId"],
];

const fromCli = (name: string) => (candidate: string) => (candidate === name ? "cli" : "default");

describe("pickClientCliOverrides", () => {
  it.each(STRING_MAPPINGS)("forwards --%s to %s", (cli, key) => {
    const overlay = pickClientCliOverrides(fromCli(cli), { [cli]: "value" }) as Record<
      string,
      unknown
    >;

    expect(overlay).toEqual({ [key]: "value" });
  });

  it.each(STRING_MAPPINGS)("ignores %s when Commander did not source it from argv", (cli) => {
    // A default-valued option reports source "default". Forwarding it anyway
    // would let a built-in outrank the config file it is supposed to lose to.
    expect(pickClientCliOverrides(() => "default", { [cli]: "value" })).toEqual({});
  });

  it("collects repeated --fallback-url into fallbackUrls", () => {
    const overlay = pickClientCliOverrides(fromCli("fallbackUrl"), {
      fallbackUrl: ["http://a", "http://b"],
    });

    expect(overlay).toEqual({ fallbackUrls: ["http://a", "http://b"] });
  });

  it("drops a non-repeatable --fallback-url rather than merging a bare string", () => {
    // fallbackUrls is spread into a peer list downstream; a string there would
    // spread per character.
    expect(pickClientCliOverrides(fromCli("fallbackUrl"), { fallbackUrl: "http://a" })).toEqual({});
  });

  it("treats --require-attestation as present-or-absent, never a parsed string", () => {
    // A security gate must not be satisfiable by any truthy-looking value.
    expect(pickClientCliOverrides(fromCli("requireAttestation"), { requireAttestation: true })).toEqual(
      { requireAttestation: true },
    );
    expect(
      pickClientCliOverrides(fromCli("requireAttestation"), { requireAttestation: "false" }),
    ).toEqual({ requireAttestation: false });
  });

  it("returns nothing when no option came from argv", () => {
    expect(pickClientCliOverrides(() => "default", {})).toEqual({});
  });
});

describe("peekConfigPath", () => {
  it("reads the space form", () => {
    expect(peekConfigPath(["node", "cli", "--config", "a.yaml"])).toBe("a.yaml");
  });

  it("reads the equals form", () => {
    expect(peekConfigPath(["node", "cli", "--config=a.yaml"])).toBe("a.yaml");
  });

  it("returns undefined when the flag is absent", () => {
    expect(peekConfigPath(["node", "cli", "ping"])).toBeUndefined();
  });

  it("rejects a trailing --config with no path", () => {
    expect(() => peekConfigPath(["node", "cli", "--config"])).toThrow(/--config requires a path/);
  });

  it("rejects --config followed by another flag", () => {
    // Without this, `--config --json` would silently read a file named --json.
    expect(() => peekConfigPath(["node", "cli", "--config", "--json"])).toThrow(
      /--config requires a path/,
    );
  });

  it("rejects an empty --config=", () => {
    expect(() => peekConfigPath(["node", "cli", "--config="])).toThrow(/--config requires a path/);
  });
});

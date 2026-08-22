import { describe, expect, it } from "vitest";
import {
  parseMeshClientYaml,
  peekConfigPath,
  pickClientCliOverrides,
  presentClientEnvOverrides,
} from "../src/file-config.js";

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

/** Variables the client reads, with the merge key each lands under. */
const ENV_SCALARS: ReadonlyArray<readonly [envVar: string, key: string]> = [
  ["MESH_NODE_URL", "url"],
  ["MESH_CHECKPOINT_TOKEN", "checkpointToken"],
  ["MESH_LOG_DIR", "logDir"],
  ["MESH_LOG_NAME", "logName"],
  ["MESH_LOG_LEVEL", "logLevel"],
  ["MESH_EXPECT_NODE_ID", "expectNodeId"],
  ["MESH_GRANT", "grant"],
];

describe("presentClientEnvOverrides", () => {
  it.each(ENV_SCALARS)("reads %s into %s", (envVar, key) => {
    expect(presentClientEnvOverrides({ [envVar]: "value" })).toEqual({ [key]: "value" });
  });

  it("treats MESH_REQUIRE_ATTESTATION as on only when set to exactly 1", () => {
    expect(presentClientEnvOverrides({ MESH_REQUIRE_ATTESTATION: "1" })).toEqual({
      requireAttestation: true,
    });
    // A gate that turns itself off for "true" is confusing; one that turns
    // itself on for anything non-empty is dangerous. Strict wins.
    for (const value of ["true", "yes", "0", ""]) {
      expect(presentClientEnvOverrides({ MESH_REQUIRE_ATTESTATION: value })).toEqual({
        requireAttestation: false,
      });
    }
  });

  it("reads nothing from an empty environment", () => {
    expect(presentClientEnvOverrides({})).toEqual({});
  });

  it("reads no variable the table above does not list", () => {
    const declared = new Set([...ENV_SCALARS.map(([envVar]) => envVar), "MESH_REQUIRE_ATTESTATION"]);
    const read = new Set<string>();
    const spy = new Proxy(
      {},
      {
        get(_target, key: string | symbol) {
          if (typeof key === "string") read.add(key);
          return undefined;
        },
      },
    ) as NodeJS.ProcessEnv;

    presentClientEnvOverrides(spy);

    expect([...read].filter((key) => !declared.has(key))).toEqual([]);
    expect(read.size).toBeGreaterThanOrEqual(declared.size);
  });
});

describe("parseMeshClientYaml", () => {
  it("rejects a multi-document file", () => {
    // Only the first document would ever be read, so the rest would be config
    // the operator wrote and the client silently ignored.
    expect(() => parseMeshClientYaml("url: http://a\n---\nurl: http://b")).toThrow(
      /single YAML document/,
    );
  });

  it("rejects a top-level sequence", () => {
    expect(() => parseMeshClientYaml("- url: http://a")).toThrow(/must be a YAML mapping/);
  });

  it("rejects an empty file", () => {
    expect(() => parseMeshClientYaml("")).toThrow(/empty/);
  });

  it("rejects a scalar document", () => {
    expect(() => parseMeshClientYaml("just-a-string")).toThrow(/must be a YAML mapping/);
  });
});

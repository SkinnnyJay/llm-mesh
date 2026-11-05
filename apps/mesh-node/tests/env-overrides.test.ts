import { describe, expect, it } from "vitest";
import { presentNodeEnvOverrides } from "../src/file-config.js";

/**
 * The env layer is a second hand-written table, with the same failure mode as
 * the CLI one: a `MESH_*` variable the operator sets and this function does not
 * read is not an error anywhere. It is simply ignored, and the YAML file or a
 * built-in wins instead.
 *
 * These cases pin the whole table, so a renamed variable or a mapping dropped
 * during a refactor fails by name rather than in whatever deployment happened
 * to depend on it.
 */

/** Variables copied through verbatim, with the merge key each lands under. */
const SCALARS: ReadonlyArray<readonly [envVar: string, key: string]> = [
  ["MESH_NODE_HOST", "host"],
  ["MESH_NODE_PORT", "port"],
  ["MESH_MAX_CONCURRENT_PER_SENDER", "maxConcurrentPerSender"],
  ["MESH_MAX_REQUESTS_PER_MINUTE_PER_SENDER", "maxRequestsPerMinutePerSender"],
  ["MESH_MAX_CONNECTIONS_PER_ADDRESS", "maxConnectionsPerAddress"],
  ["MESH_MAX_CONNECTIONS", "maxConnections"],
  ["MESH_DATA_DIR", "dataDir"],
  ["MESH_OLLAMA_URL", "ollamaUrl"],
  ["MESH_OLLAMA_MODEL", "model"],
  ["MESH_RELAY_DATA_LIMIT_BYTES", "relayDataLimitBytes"],
  ["MESH_RELAY_DURATION_LIMIT_MS", "relayDurationLimitMs"],
  ["MESH_RELAY_MAX_RESERVATIONS", "relayMaxReservations"],
  ["MESH_CHECKPOINT_TOKEN", "checkpointToken"],
  ["MESH_LOG_DIR", "logDir"],
  ["MESH_LOG_NAME", "logName"],
  ["MESH_LOG_LEVEL", "logLevel"],
  ["MESH_NODE_GRANT", "grant"],
];

/** Comma-separated variables that become arrays. */
const LISTS: ReadonlyArray<readonly [envVar: string, key: string]> = [
  ["MESH_ALLOWED_PEERS", "allowedPeers"],
  ["MESH_BOOTSTRAP_PEERS", "bootstrapPeers"],
  ["MESH_NOSTR_RELAYS", "nostrRelays"],
  ["MESH_NOSTR_ANNOUNCERS", "nostrAnnouncers"],
  ["MESH_ALLOWED_ISSUERS", "allowedIssuers"],
  ["MESH_EXECUTOR", "executor"],
  ["MESH_GRANT_ROOTS", "trustedGrantRoots"],
  ["MESH_DENIED_SENDERS", "deniedSenders"],
  ["MESH_TRUSTED_PROXIES", "trustedProxies"],
];

/** Variables read as exactly "1", never as general truthiness. */
const FLAGS: ReadonlyArray<readonly [envVar: string, key: string]> = [
  ["MESH_AUTONAT", "autoNat"],
  ["MESH_DCUTR", "dcutr"],
  ["MESH_DHT", "dht"],
  ["MESH_REQUIRE_CHECKPOINT_ISSUERS", "requireAllowedIssuers"],
  ["MESH_REQUIRE_CHECKPOINT_PROOF", "requireCheckpointProof"],
];

const overlay = (env: NodeJS.ProcessEnv): Record<string, unknown> =>
  presentNodeEnvOverrides(env) as Record<string, unknown>;

describe("presentNodeEnvOverrides", () => {
  it.each(SCALARS)("reads %s into %s", (envVar, key) => {
    expect(overlay({ [envVar]: "value" })).toEqual({ [key]: "value" });
  });

  it.each(LISTS)("splits %s into %s", (envVar, key) => {
    expect(overlay({ [envVar]: "a, b ,c" })).toEqual({ [key]: ["a", "b", "c"] });
  });

  it.each(LISTS)("drops empty entries in %s", (envVar, key) => {
    // A trailing comma is easy to leave in a compose file; an empty peer URL
    // would otherwise be dialled.
    expect(overlay({ [envVar]: "a,,b," })).toEqual({ [key]: ["a", "b"] });
  });

  it.each(FLAGS)("treats %s as on only when set to exactly 1", (envVar, key) => {
    expect(overlay({ [envVar]: "1" })).toEqual({ [key]: true });
    // "true", "yes" and "0" are all off. Anything looser would let a typo
    // enable a network behaviour the operator did not ask for.
    for (const value of ["true", "yes", "0", ""]) {
      expect(overlay({ [envVar]: value })).toEqual({ [key]: false });
    }
  });

  it("reads nothing from an empty environment", () => {
    expect(overlay({})).toEqual({});
  });

  it("distinguishes an empty value from an unset variable", () => {
    // Present-but-empty is still an override: it is how an operator clears a
    // value that the YAML file would otherwise supply.
    expect(overlay({ MESH_LOG_LEVEL: "" })).toEqual({ logLevel: "" });
    expect(overlay({})).not.toHaveProperty("logLevel");
  });

  it("reads no variable the tables above do not list", () => {
    // Guards the tables themselves. A Proxy records every key the function
    // touches, so a variable added to the function without a case here shows up
    // as an unlisted read rather than passing unnoticed.
    const declared = new Set([...SCALARS, ...LISTS, ...FLAGS].map(([envVar]) => envVar));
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

    presentNodeEnvOverrides(spy);

    expect([...read].filter((key) => !declared.has(key))).toEqual([]);
    expect(read.size).toBeGreaterThanOrEqual(declared.size);
  });
});

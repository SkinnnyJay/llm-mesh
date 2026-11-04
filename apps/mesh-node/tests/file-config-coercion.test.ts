import { describe, expect, it } from "vitest";
import {
  MeshNodeFileConfigSchema,
  STRINGIFIED_NODE_FILE_KEYS,
  mergeNodeConfig,
  NODE_BUILTINS,
} from "../src/file-config.js";

/**
 * `fileToOverlay` converts some file fields to strings and copies the rest
 * through an unchecked cast. The set of converted keys therefore has to match
 * the set the schema lets you write as a number — and nothing about the types
 * enforces that, because the copy goes through `Record<string, unknown>`.
 *
 * This derives the expected set by probing the schema rather than restating it,
 * so adding a `number | string` field and forgetting the conversion fails here.
 */
function acceptsBothNumberAndString(key: string): boolean {
  const asNumber = MeshNodeFileConfigSchema.safeParse({ [key]: 1 });
  const asString = MeshNodeFileConfigSchema.safeParse({ [key]: "1" });
  return asNumber.success && asString.success;
}

describe("file config numeric coercion", () => {
  it("stringifies exactly the fields the schema accepts as either", () => {
    const dual = Object.keys(MeshNodeFileConfigSchema.shape)
      .filter(acceptsBothNumberAndString)
      .sort();

    expect(dual).toEqual([...STRINGIFIED_NODE_FILE_KEYS]);
  });

  it("turns numbers from YAML into the strings the merged config expects", () => {
    const merged = mergeNodeConfig({
      builtIns: NODE_BUILTINS,
      fromFile: {
        port: 9000,
        libp2pPort: 9001,
        cliAgentTimeoutSeconds: 30,
        relayDataLimitBytes: 1024,
        relayDurationLimitMs: 2048,
        relayMaxReservations: 4,
        maxConcurrentPerSender: 4,
        maxRequestsPerMinutePerSender: 60,
        maxConnectionsPerAddress: 32,
        maxConnections: 512,
      },
      fromEnvPresent: {},
      fromCli: {},
    });

    for (const key of STRINGIFIED_NODE_FILE_KEYS) {
      expect(typeof (merged as unknown as Record<string, unknown>)[key], key).toBe(
        "string",
      );
    }
  });

  it("leaves the plain-number fields as numbers", () => {
    const merged = mergeNodeConfig({
      builtIns: NODE_BUILTINS,
      fromFile: { mdnsPeersTimeoutMs: 2500, nostrPeersTimeoutMs: 4500 },
      fromEnvPresent: {},
      fromCli: {},
    });

    expect(merged.mdnsPeersTimeoutMs).toBe(2500);
    expect(merged.nostrPeersTimeoutMs).toBe(4500);
  });
});

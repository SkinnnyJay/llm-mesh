import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startNode } from "../src/start.js";
import { resolveCheckpointExport } from "../src/options.js";

/**
 * Two guards decide whether strangers can reach this node's checkpoint routes,
 * and both used to read the HTTP bind host. A circuit-relay reservation is made
 * over an *outbound* dial, so it hands a loopback-bound node a publicly dialable
 * address without changing that host at all — and the libp2p checkpoint handlers
 * are registered to run over relayed connections.
 *
 * The documented recipe in README.md is `--transport libp2p --relay --relay-peer
 * …` with no --host, which is exactly this shape: reachable from the internet,
 * export policy resolved to "open", issuer allowlist empty.
 */

const RELAY = "/ip4/198.51.100.7/tcp/4001/p2p/12D3KooWRCMki21ggLZopoQYdjfPDcNJrQfAZs9VcV1yZXpzgzwb";

const tempDataDir = () => mkdtemp(path.join(os.tmpdir(), "mesh-relay-reach-"));

describe("checkpoint export policy", () => {
  it("stays open for a node nothing can reach but this machine", () => {
    expect(resolveCheckpointExport(false, undefined, false)).toEqual({ mode: "open" });
  });

  it("shuts once the node is reachable and named no secret", () => {
    expect(resolveCheckpointExport(true, undefined, false)).toEqual({ mode: "closed" });
  });

  it("prefers an explicit token over either reach", () => {
    expect(resolveCheckpointExport(true, "s3cret", false)).toEqual({ mode: "token", token: "s3cret" });
    expect(resolveCheckpointExport(false, "s3cret", false)).toEqual({ mode: "token", token: "s3cret" });
  });

  it("honours the operator's explicit opt-out", () => {
    expect(resolveCheckpointExport(true, undefined, true)).toEqual({ mode: "open" });
  });
});

describe("startNode reach guards", () => {
  it("refuses a relay-reachable node while any signer may rehydrate", async () => {
    // Same refusal a --host 0.0.0.0 bind already gets. A reservation makes the
    // node dialable by anyone who can reach the relay, so "any valid signature"
    // means any stranger's session state.
    await expect(
      startNode({
        transport: "libp2p",
        relay: true,
        relayPeers: [RELAY],
        port: 0,
        dataDir: await tempDataDir(),
      }),
    ).rejects.toThrow("open rehydrate door");
  });

  it("refuses an announce-reachable node on the same grounds", async () => {
    // Announcing an address is a statement that other hosts can dial it.
    await expect(
      startNode({
        transport: "libp2p",
        announceAddresses: ["/ip4/198.51.100.7/tcp/4001"],
        libp2pPort: 4001,
        port: 0,
        dataDir: await tempDataDir(),
      }),
    ).rejects.toThrow("open rehydrate door");
  });

  it("refuses a relay-reachable cli-agent node without the public opt-in", async () => {
    // cli-agent has tool-executing capability; the relay is the same exposure
    // a non-loopback bind gives it.
    await expect(
      startNode({
        transport: "libp2p",
        relay: true,
        relayPeers: [RELAY],
        executor: "cli-agent",
        allowedCheckpointIssuers: ["node_0123456789abcdef0123456789abcdef"],
        port: 0,
        dataDir: await tempDataDir(),
      }),
    ).rejects.toThrow(/cli-agent/);
  });

  it("still starts a relay-reachable node once the operator names issuers", async () => {
    // The guard must be a prompt to configure, not a wall.
    const node = await startNode({
      transport: "libp2p",
      relay: true,
      relayPeers: [RELAY],
      allowedCheckpointIssuers: ["node_0123456789abcdef0123456789abcdef"],
      port: 0,
      dataDir: await tempDataDir(),
    });
    try {
      expect(node.nodeId).toMatch(/^node_/);
    } finally {
      await node.stop();
    }
  }, 30_000);
});

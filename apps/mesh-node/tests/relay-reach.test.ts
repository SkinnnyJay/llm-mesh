import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reachesBeyondLoopback } from "../src/addresses.js";
import { resolveCheckpointExport } from "../src/options.js";
import { startNode } from "../src/start.js";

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
    expect(resolveCheckpointExport(true, "s3cret", false)).toEqual({
      mode: "token",
      token: "s3cret",
    });
    expect(resolveCheckpointExport(false, "s3cret", false)).toEqual({
      mode: "token",
      token: "s3cret",
    });
  });

  it("honours the operator's explicit opt-out", () => {
    expect(resolveCheckpointExport(true, undefined, true)).toEqual({ mode: "open" });
  });
});

describe("startNode reach guards", () => {
  it("refuses a relay-reachable node while any signer may rehydrate", async () => {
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

describe("reachesBeyondLoopback — outbound libp2p peering", () => {
  const base = {
    host: "127.0.0.1",
    relayPeers: [] as string[],
    announceAddresses: [] as string[],
    transport: "libp2p" as const,
    peers: [] as string[],
    bootstrapPeers: [] as string[],
    dht: false,
  };

  it("is false for a node that peers only with this machine", () => {
    expect(
      reachesBeyondLoopback({
        ...base,
        peers: ["/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWABC"],
      }),
    ).toBe(false);
  });

  it("is true once it dials a peer off this machine", () => {
    expect(
      reachesBeyondLoopback({
        ...base,
        peers: ["/ip4/198.51.100.7/tcp/4001/p2p/12D3KooWABC"],
      }),
    ).toBe(true);
  });

  it("is true for a remote bootstrap peer", () => {
    expect(
      reachesBeyondLoopback({
        ...base,
        bootstrapPeers: ["/dns4/bootstrap.example/tcp/4001/p2p/12D3KooWABC"],
      }),
    ).toBe(true);
  });

  it("is true with the DHT on, which dials peers nobody named", () => {
    expect(reachesBeyondLoopback({ ...base, dht: true })).toBe(true);
  });

  it("ignores libp2p peering when libp2p is not running", () => {
    expect(
      reachesBeyondLoopback({
        ...base,
        transport: "http",
        peers: ["/ip4/198.51.100.7/tcp/4001/p2p/12D3KooWABC"],
        dht: true,
      }),
    ).toBe(false);
  });

  it("still counts an http peer url that is off this machine", () => {
    expect(
      reachesBeyondLoopback({ ...base, transport: "http", peers: ["http://198.51.100.7:8787"] }),
    ).toBe(false);
  });
});

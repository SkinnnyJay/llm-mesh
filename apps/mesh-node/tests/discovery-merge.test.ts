import type { TrustProfile } from "@mesh/protocol";
import { describe, expect, it } from "vitest";
import {
  discoverableAddress,
  healthProbe,
  MAX_DISCOVERED_PEERS_PER_SOURCE,
  mergeDiscoveredPeers,
  type PeerAnnouncement,
} from "../src/discovery.js";

type Peer = { baseUrl: string; trustProfile: TrustProfile };

const SELF_ID = "self-node";
const SELF_URL = "http://127.0.0.1:8787";

const yields =
  (...announcements: PeerAnnouncement[]) =>
  async function* () {
    for (const announcement of announcements) yield announcement;
  };

async function merge(peers: Peer[], ...announcements: PeerAnnouncement[]): Promise<Peer[]> {
  await mergeDiscoveredPeers(peers, {
    browse: yields(...announcements),
    timeoutMs: 1_000,
    selfNodeId: SELF_ID,
    selfBaseUrl: SELF_URL,
  });
  return peers;
}

describe("mergeDiscoveredPeers", () => {
  it("admits a discovered peer as public, never owned", () => {
    return expect(merge([], { baseUrl: "http://10.0.0.5:8787", nodeId: "other" })).resolves.toEqual([
      { baseUrl: "http://10.0.0.5:8787", trustProfile: "public" },
    ]);
  });

  it("skips this node's own advertisement by node id", async () => {
    await expect(merge([], { baseUrl: "http://10.0.0.9:8787", nodeId: SELF_ID })).resolves.toEqual(
      [],
    );
  });

  it("skips this node's own advertisement by base url", async () => {
    await expect(merge([], { baseUrl: SELF_URL })).resolves.toEqual([]);
  });

  it("leaves an already-configured owned peer alone", async () => {
    const configured: Peer[] = [{ baseUrl: "http://10.0.0.5:8787", trustProfile: "owned" }];

    await expect(merge(configured, { baseUrl: "http://10.0.0.5:8787", nodeId: "other" })).resolves.toEqual(
      [{ baseUrl: "http://10.0.0.5:8787", trustProfile: "owned" }],
    );
  });

  it("adds a repeated announcement only once", async () => {
    const peers = await merge(
      [],
      { baseUrl: "http://10.0.0.5:8787", nodeId: "a" },
      { baseUrl: "http://10.0.0.5:8787", nodeId: "a" },
    );

    expect(peers).toHaveLength(1);
  });

  it("appends in place so a running node sees them on the next request", async () => {
    const peers: Peer[] = [{ baseUrl: "http://10.0.0.1:8787", trustProfile: "owned" }];
    const same = peers;

    await merge(peers, { baseUrl: "http://10.0.0.5:8787", nodeId: "other" });

    expect(same).toHaveLength(2);
    expect(same[0]).toEqual({ baseUrl: "http://10.0.0.1:8787", trustProfile: "owned" });
  });

  it("stops the browse when the deadline passes", async () => {
    let aborted = false;
    const never: Parameters<typeof mergeDiscoveredPeers>[1]["browse"] = async function* (signal) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      aborted = signal.aborted;
    };

    await mergeDiscoveredPeers([], {
      browse: never,
      timeoutMs: 20,
      selfNodeId: SELF_ID,
      selfBaseUrl: SELF_URL,
    });

    expect(aborted).toBe(true);
  });
});

describe("healthProbe", () => {
  it("keeps libp2p peers without probing them", async () => {
    await expect(healthProbe("/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWABCDEF")).resolves.toBe(true);
  });

  it("reports an unreachable http peer as unhealthy rather than throwing", async () => {
    await expect(healthProbe("http://127.0.0.1:1")).resolves.toBe(false);
  });
});

describe("discoverableAddress", () => {
  it.each([
    ["http://127.0.0.1:8787", "http://127.0.0.1:8787"],
    ["http://127.0.0.1:8787/", "http://127.0.0.1:8787"],
    ["https://node.example:443", "https://node.example"],
    ["http://192.168.1.20:8787", "http://192.168.1.20:8787"],
    ["/ip4/10.0.0.2/tcp/4001/p2p/12D3KooWPeer", "/ip4/10.0.0.2/tcp/4001/p2p/12D3KooWPeer"],
  ])("accepts %s", (address, expected) => {
    expect(discoverableAddress(address)).toBe(expected);
  });

  it.each([
    "http://169.254.169.254",
    "http://[fe80::1]:8787",
    "http://0.0.0.0:8787",
    "http://[::]:8787",
    "http://user:secret@127.0.0.1:8787",
    "http://127.0.0.1:8787/v1/execute",
    "http://127.0.0.1:8787?next=x",
    "http://127.0.0.1:8787#x",
    "file:///etc/passwd",
    "ftp://127.0.0.1:21",
    "not a url",
    "/ip4/169.254.169.254/tcp/4001/p2p/12D3KooWPeer",
    "/ip4/0.0.0.0/tcp/4001/p2p/12D3KooWPeer",
    "libp2p:12D3KooWPeer",
  ])("refuses %s", (address) => {
    expect(discoverableAddress(address)).toBeUndefined();
  });
});

describe("the discovery budget", () => {
  it("stops one source at its budget and ends that browse", async () => {
    const peers: Peer[] = [];
    let yielded = 0;
    await mergeDiscoveredPeers(peers, {
      browse: async function* () {
        for (let i = 0; i < 1_000; i += 1) {
          yielded += 1;
          yield { baseUrl: `http://127.0.0.1:${20_000 + i}` };
        }
      },
      timeoutMs: 1_000,
      selfNodeId: SELF_ID,
      selfBaseUrl: SELF_URL,
    });

    expect(peers).toHaveLength(MAX_DISCOVERED_PEERS_PER_SOURCE);
    expect(yielded).toBe(MAX_DISCOVERED_PEERS_PER_SOURCE);
  });

  it("does not count configured peers against a source's budget", async () => {
    const peers: Peer[] = [{ baseUrl: "http://127.0.0.1:9000", trustProfile: "owned" }];
    await mergeDiscoveredPeers(peers, {
      browse: async function* () {
        for (let i = 0; i < 100; i += 1) yield { baseUrl: `http://127.0.0.1:${20_000 + i}` };
      },
      timeoutMs: 1_000,
      selfNodeId: SELF_ID,
      selfBaseUrl: SELF_URL,
    });

    expect(peers).toHaveLength(1 + MAX_DISCOVERED_PEERS_PER_SOURCE);
    expect(peers[0]).toEqual({ baseUrl: "http://127.0.0.1:9000", trustProfile: "owned" });
  });
});

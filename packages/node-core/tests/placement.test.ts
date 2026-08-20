import { describe, expect, it } from "vitest";
import { selectPeers } from "../src/index.js";

const normal = { localOnly: false } as const;
const priv = { localOnly: false, sensitivity: "private" } as const;

const owned = { baseUrl: "http://127.0.0.1:8788" } as const;
const ownedTwo = { baseUrl: "http://127.0.0.1:8789" } as const;
const publicPeer = {
  baseUrl: "http://public.example:8790",
  trustProfile: "public",
} as const;

describe("selectPeers", () => {
  it("returns every peer for normal work, in configuration order", () => {
    expect(selectPeers({ peers: [owned, publicPeer], policy: normal })).toEqual([
      owned,
      publicPeer,
    ]);
  });

  it("returns a copy rather than aliasing the caller's array", () => {
    const peers = [owned, ownedTwo];
    const selected = selectPeers({ peers, policy: normal });

    expect(selected).not.toBe(peers);
    selected.shift();
    expect(peers).toHaveLength(2);
  });

  it("drops public peers for private work", () => {
    expect(selectPeers({ peers: [publicPeer], policy: priv })).toEqual([]);
  });

  it("keeps owned peers in order when filtering private work", () => {
    expect(selectPeers({ peers: [publicPeer, ownedTwo], policy: priv })).toEqual([
      ownedTwo,
    ]);
  });

  it("treats a peer without a trust profile as owned", () => {
    expect(selectPeers({ peers: [owned], policy: priv })).toEqual([owned]);
  });

  it("returns nothing when no peers are configured", () => {
    expect(selectPeers({ peers: [], policy: priv })).toEqual([]);
  });
});

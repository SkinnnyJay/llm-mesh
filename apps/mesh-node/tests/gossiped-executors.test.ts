import { describe, expect, it } from "vitest";
import {
  createGossipedExecutors,
  MAX_GOSSIPED_PEERS,
} from "../src/gossiped-executors.js";

const PEER = "12D3KooWPeerA";
const RELAY = "12D3KooWRelay";

describe("executors learned from capability gossip", () => {
  it("answers for a peer's address from its record", () => {
    const store = createGossipedExecutors(() => 1_000);
    store.remember({ peerId: PEER, executors: ["ollama"], expiresAtMs: 2_000 });

    expect(store.lookup(`/ip4/10.0.0.2/tcp/4001/p2p/${PEER}`)).toEqual(["ollama"]);
    expect(store.lookup(`libp2p:/ip4/10.0.0.2/tcp/4001/p2p/${PEER}`)).toEqual(["ollama"]);
  });

  it("names the target of a relayed address, not the relay", () => {
    const store = createGossipedExecutors(() => 1_000);
    store.remember({ peerId: RELAY, executors: ["fake"], expiresAtMs: 2_000 });
    store.remember({ peerId: PEER, executors: ["ollama"], expiresAtMs: 2_000 });

    expect(
      store.lookup(`/ip4/10.0.0.9/tcp/4001/p2p/${RELAY}/p2p-circuit/p2p/${PEER}`),
    ).toEqual(["ollama"]);
  });

  it("knows nothing about an http peer or a multiaddr without a peer id", () => {
    const store = createGossipedExecutors(() => 1_000);
    store.remember({ peerId: PEER, executors: ["ollama"], expiresAtMs: 2_000 });

    expect(store.lookup("http://10.0.0.2:8787")).toBeUndefined();
    expect(store.lookup("/ip4/10.0.0.2/tcp/4001")).toBeUndefined();
  });

  it("stops answering once the record expires, so the gateway probes instead", () => {
    let now = 1_000;
    const store = createGossipedExecutors(() => now);
    store.remember({ peerId: PEER, executors: ["ollama"], expiresAtMs: 2_000 });

    now = 2_000;

    expect(store.lookup(`/p2p/${PEER}`)).toBeUndefined();
  });

  it("keeps the newest record a peer sent", () => {
    const store = createGossipedExecutors(() => 1_000);
    store.remember({ peerId: PEER, executors: ["ollama"], expiresAtMs: 2_000 });
    store.remember({ peerId: PEER, executors: ["ollama", "cli-agent"], expiresAtMs: 3_000 });

    expect(store.lookup(`/p2p/${PEER}`)).toEqual(["ollama", "cli-agent"]);
  });

  it("forgets the stalest peer rather than every peer that ever gossiped", () => {
    const store = createGossipedExecutors(() => 1_000);
    for (let i = 0; i <= MAX_GOSSIPED_PEERS; i += 1) {
      store.remember({ peerId: `peer${i}`, executors: ["fake"], expiresAtMs: 2_000 });
    }

    expect(store.lookup("/p2p/peer0")).toBeUndefined();
    expect(store.lookup(`/p2p/peer${MAX_GOSSIPED_PEERS}`)).toEqual(["fake"]);
  });
});

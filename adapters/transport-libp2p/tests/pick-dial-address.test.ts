import { multiaddr } from "@multiformats/multiaddr";
import { describe, expect, it } from "vitest";
import { pickDialAddress } from "../src/index.js";

const PEER = "12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEg";
const RELAY = "12D3KooWAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB";

describe("pickDialAddress", () => {
  it("prefers a routable direct address over a circuit", () => {
    const picked = pickDialAddress(
      [
        multiaddr(`/dns4/relay/tcp/4001/p2p/${RELAY}/p2p-circuit/p2p/${PEER}`),
        multiaddr(`/ip4/172.31.10.10/tcp/4001/p2p/${PEER}`),
      ],
      PEER,
    );
    expect(picked?.toString()).toContain("172.31.10.10");
  });

  it("prefers a circuit address over loopback", () => {
    const picked = pickDialAddress(
      [
        multiaddr(`/ip4/127.0.0.1/tcp/4001/p2p/${PEER}`),
        multiaddr(`/dns4/relay/tcp/4001/p2p/${RELAY}/p2p-circuit/p2p/${PEER}`),
      ],
      PEER,
    );
    expect(picked?.toString()).toContain("p2p-circuit");
  });

  it("prefers a LAN address over loopback when no circuit exists", () => {
    const picked = pickDialAddress(
      [
        multiaddr(`/ip4/127.0.0.1/tcp/4001/p2p/${PEER}`),
        multiaddr(`/ip4/172.31.10.10/tcp/4001/p2p/${PEER}`),
      ],
      PEER,
    );
    expect(picked?.toString()).toContain("172.31.10.10");
  });

  it("still returns loopback when that is the only address", () => {
    const only = multiaddr(`/ip4/127.0.0.1/tcp/4001/p2p/${PEER}`);
    expect(pickDialAddress([only], PEER)?.toString()).toBe(only.toString());
  });
});

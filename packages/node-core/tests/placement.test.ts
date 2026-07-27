import { describe, expect, it } from "vitest";
import { placeWork } from "../src/index.js";

const normal = { localOnly: false } as const;
const priv = { localOnly: false, sensitivity: "private" } as const;

const owned = { baseUrl: "http://127.0.0.1:8788" } as const;
const ownedTwo = { baseUrl: "http://127.0.0.1:8789" } as const;
const publicPeer = {
  baseUrl: "http://public.example:8790",
  trustProfile: "public",
} as const;

describe("placeWork", () => {
  it("runs locally when no peers are configured", () => {
    expect(placeWork({ peers: [], policy: normal })).toEqual({ mode: "local" });
  });

  it("forwards to the only configured peer", () => {
    expect(placeWork({ peers: [owned], policy: normal })).toEqual({
      mode: "forward",
      baseUrl: owned.baseUrl,
    });
  });

  it("forwards to the first peer when several are configured", () => {
    expect(placeWork({ peers: [owned, ownedTwo], policy: normal })).toEqual({
      mode: "forward",
      baseUrl: owned.baseUrl,
    });
  });

  it("runs locally for local-only work even when peers are configured", () => {
    expect(
      placeWork({ peers: [owned], policy: { localOnly: true } }),
    ).toEqual({ mode: "local" });
  });

  it("runs local-only private work locally instead of denying it", () => {
    expect(
      placeWork({
        peers: [publicPeer],
        policy: { localOnly: true, sensitivity: "private" },
      }),
    ).toEqual({ mode: "local" });
  });

  it("forwards normal work to a public peer", () => {
    expect(placeWork({ peers: [publicPeer], policy: normal })).toEqual({
      mode: "forward",
      baseUrl: publicPeer.baseUrl,
    });
  });

  it("denies private work when every configured peer is public", () => {
    expect(placeWork({ peers: [publicPeer], policy: priv })).toEqual({
      mode: "deny",
    });
  });

  it("skips public peers and forwards private work to the first owned peer", () => {
    expect(placeWork({ peers: [publicPeer, ownedTwo], policy: priv })).toEqual({
      mode: "forward",
      baseUrl: ownedTwo.baseUrl,
    });
  });

  it("treats a peer without a trust profile as owned", () => {
    expect(placeWork({ peers: [owned], policy: priv })).toEqual({
      mode: "forward",
      baseUrl: owned.baseUrl,
    });
  });

  it("runs private work locally when no peers are configured", () => {
    expect(placeWork({ peers: [], policy: priv })).toEqual({ mode: "local" });
  });
});

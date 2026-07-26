import { describe, expect, it } from "vitest";
import { placeWork } from "../src/index.js";

describe("placeWork", () => {
  it("runs locally when no peers are configured", () => {
    expect(placeWork({ peers: [] })).toEqual({ mode: "local" });
  });

  it("forwards to the only configured peer", () => {
    expect(placeWork({ peers: [{ baseUrl: "http://127.0.0.1:8788" }] })).toEqual({
      mode: "forward",
      baseUrl: "http://127.0.0.1:8788",
    });
  });

  it("forwards to the first peer when several are configured", () => {
    expect(
      placeWork({
        peers: [
          { baseUrl: "http://127.0.0.1:8788" },
          { baseUrl: "http://127.0.0.1:8789" },
        ],
      }),
    ).toEqual({ mode: "forward", baseUrl: "http://127.0.0.1:8788" });
  });
});

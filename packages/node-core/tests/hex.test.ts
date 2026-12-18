import { describe, expect, it } from "vitest";
import { hexToBytes } from "../src/hex.js";

describe("hexToBytes", () => {
  it("decodes hex of either case", () => {
    expect(hexToBytes("00ffAb")).toEqual(Uint8Array.of(0, 255, 171));
  });

  it.each(["", "abc", "zz", "ab zz", "00ffzz", "0x00", "ab\n"])("rejects %o", (value) => {
    expect(hexToBytes(value)).toBeNull();
  });
});

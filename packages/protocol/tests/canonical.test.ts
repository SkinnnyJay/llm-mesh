import { describe, expect, it } from "vitest";
import { canonicalBytes, canonicalJson } from "../src/canonical.js";

describe("JCS canonicalize", () => {
  it("is stable under key reordering", () => {
    const a = { z: 1, a: { y: 2, b: 3 } };
    const b = { a: { b: 3, y: 2 }, z: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(Buffer.from(canonicalBytes(a)).equals(Buffer.from(canonicalBytes(b)))).toBe(
      true,
    );
  });

  it("matches a locked golden string", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
});

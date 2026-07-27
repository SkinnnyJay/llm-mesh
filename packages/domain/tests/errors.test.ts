import { describe, expect, it } from "vitest";
import { MeshErrorCode, publicError } from "../src/index.js";

describe("MeshErrorCode", () => {
  it("builds a public error without stack leakage fields", () => {
    const err = publicError(MeshErrorCode.InvalidSignature, "bad sig");
    expect(err.code).toBe("INVALID_SIGNATURE");
    expect(err.message).toBe("bad sig");
    expect(err).not.toHaveProperty("stack");
  });
});

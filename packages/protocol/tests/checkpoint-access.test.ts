import { describe, expect, it } from "vitest";
import { decideCheckpointExport, parseBearerToken } from "../src/checkpoint-access.js";

describe("decideCheckpointExport", () => {
  it("allows anyone when the policy is open", () => {
    expect(decideCheckpointExport({ mode: "open" }, undefined)).toBe("allow");
  });

  it("shuts when no policy was configured at all", () => {
    // A transport wired without a policy used to serve the transcript to
    // anyone who asked — the exact failure this route guards against, and one
    // that a dropped field during a refactor would reintroduce silently.
    expect(decideCheckpointExport(undefined, undefined)).toBe("closed");
    expect(decideCheckpointExport(undefined, "any-token")).toBe("closed");
  });

  it("allows the matching token and refuses everything else", () => {
    const policy = { mode: "token", token: "s3cret" } as const;

    expect(decideCheckpointExport(policy, "s3cret")).toBe("allow");
    expect(decideCheckpointExport(policy, "wrong")).toBe("unauthorized");
    expect(decideCheckpointExport(policy, "s3cre")).toBe("unauthorized");
    expect(decideCheckpointExport(policy, "")).toBe("unauthorized");
    expect(decideCheckpointExport(policy, undefined)).toBe("unauthorized");
  });

  it("refuses a closed export even when a token is presented", () => {
    expect(decideCheckpointExport({ mode: "closed" }, "s3cret")).toBe("closed");
  });
});

describe("parseBearerToken", () => {
  it("reads the token out of an Authorization header", () => {
    expect(parseBearerToken("Bearer s3cret")).toBe("s3cret");
    expect(parseBearerToken("bearer s3cret")).toBe("s3cret");
  });

  it("yields undefined for a missing or non-bearer header", () => {
    expect(parseBearerToken(undefined)).toBeUndefined();
    expect(parseBearerToken("")).toBeUndefined();
    expect(parseBearerToken("Basic dXNlcjpwYXNz")).toBeUndefined();
    expect(parseBearerToken("Bearer")).toBeUndefined();
  });
});

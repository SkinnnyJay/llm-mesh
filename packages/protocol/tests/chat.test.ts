import { describe, expect, it } from "vitest";
import { DataPolicySchema } from "../src/index.js";

describe("DataPolicySchema", () => {
  it("defaults sensitivity to normal for a policy that only declares localOnly", () => {
    expect(DataPolicySchema.parse({ localOnly: false })).toEqual({
      localOnly: false,
      sensitivity: "normal",
    });
  });

  it("keeps an explicit private sensitivity", () => {
    expect(DataPolicySchema.parse({ localOnly: false, sensitivity: "private" })).toEqual({
      localOnly: false,
      sensitivity: "private",
    });
  });

  it("rejects an unknown sensitivity", () => {
    expect(() =>
      DataPolicySchema.parse({ localOnly: false, sensitivity: "secret" }),
    ).toThrow();
  });

  it("rejects unknown keys", () => {
    expect(() => DataPolicySchema.parse({ localOnly: false, extra: true })).toThrow();
  });
});

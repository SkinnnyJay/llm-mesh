/**
 * Sanity checks for scripts that operators are expected to run.
 * No cosign binary is required; these tests only verify that the scripts
 * are present and executable.
 */
import { describe, it, expect } from "vitest";
import { accessSync, constants } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

describe("scripts/cosign-verify-blob.sh", () => {
  const script = resolve(root, "scripts/cosign-verify-blob.sh");

  it("exists", () => {
    expect(() => accessSync(script, constants.F_OK)).not.toThrow();
  });

  it("is executable", () => {
    expect(() => accessSync(script, constants.X_OK)).not.toThrow();
  });
});

describe("scripts/chaos-local-mesh.sh", () => {
  const script = resolve(root, "scripts/chaos-local-mesh.sh");

  it("exists", () => {
    expect(() => accessSync(script, constants.F_OK)).not.toThrow();
  });

  it("is executable", () => {
    expect(() => accessSync(script, constants.X_OK)).not.toThrow();
  });
});

describe("scripts/lib/local-mesh.sh", () => {
  const script = resolve(root, "scripts/lib/local-mesh.sh");

  it("exists", () => {
    expect(() => accessSync(script, constants.F_OK)).not.toThrow();
  });
});

describe("scripts/build.sh", () => {
  const script = resolve(root, "scripts/build.sh");

  it("exists and is executable", () => {
    expect(() => accessSync(script, constants.F_OK)).not.toThrow();
    expect(() => accessSync(script, constants.X_OK)).not.toThrow();
  });
});

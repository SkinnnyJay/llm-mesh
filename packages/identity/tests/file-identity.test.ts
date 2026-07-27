import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateIdentity } from "../src/index.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function tempIdentityPath(): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-id-${randomBytes(4).toString("hex")}-`),
  );
  tmpDirs.push(dir);
  return path.join(dir, "identity.json");
}

describe("loadOrCreateIdentity", () => {
  it("returns the same nodeId on second call with the same path", async () => {
    const identityPath = await tempIdentityPath();

    const first = await loadOrCreateIdentity(identityPath);
    const second = await loadOrCreateIdentity(identityPath);

    await expect(first.getNodeId()).resolves.toBe(await second.getNodeId());
  });

  it("throws a clear error for corrupt or invalid identity files", async () => {
    const identityPath = await tempIdentityPath();

    // totally corrupt
    await writeFile(identityPath, "not json", "utf8");
    await expect(loadOrCreateIdentity(identityPath)).rejects.toThrow();

    // wrong version
    await writeFile(
      identityPath,
      JSON.stringify({ version: 2, algorithm: "ed25519", seedHex: "aa".repeat(32) }),
      "utf8",
    );
    await expect(loadOrCreateIdentity(identityPath)).rejects.toThrow(/invalid/i);

    // wrong algorithm
    await writeFile(
      identityPath,
      JSON.stringify({ version: 1, algorithm: "rsa", seedHex: "aa".repeat(32) }),
      "utf8",
    );
    await expect(loadOrCreateIdentity(identityPath)).rejects.toThrow(/invalid/i);

    // seed too short
    await writeFile(
      identityPath,
      JSON.stringify({ version: 1, algorithm: "ed25519", seedHex: "aa".repeat(16) }),
      "utf8",
    );
    await expect(loadOrCreateIdentity(identityPath)).rejects.toThrow(/invalid/i);
  });

  it("returns a different nodeId for a different path", async () => {
    const pathA = await tempIdentityPath();
    const pathB = await tempIdentityPath();

    const idA = await loadOrCreateIdentity(pathA);
    const idB = await loadOrCreateIdentity(pathB);

    expect(await idA.getNodeId()).not.toBe(await idB.getNodeId());
  });
});

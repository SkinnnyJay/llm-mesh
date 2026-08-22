/**
 * The refusals `mesh-node grant issue` makes. An operator meets these before a
 * peer ever does, so each one has to name the flag and what it wanted.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MAX_GRANT_TTL_MS } from "@mesh/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_GRANT_TTL_SECONDS,
  grantRoot,
  issueGrant,
  resolveGrantTtlSeconds,
} from "../src/grant.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function rootKeyPath(): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-grant-cli-${randomBytes(4).toString("hex")}-`),
  );
  dirs.push(dir);
  return path.join(dir, "fleet-root.json");
}

const SUBJECT = "a".repeat(64);

describe("grant issue", () => {
  it("creates the root key on first use and returns its public key", async () => {
    const keyPath = await rootKeyPath();

    const first = await grantRoot(keyPath);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    // Same file, same fleet: minting a new root here would silently orphan
    // every grant already issued.
    await expect(grantRoot(keyPath)).resolves.toBe(first);
  });

  it("refuses a subject that is not an Ed25519 public key", async () => {
    await expect(
      issueGrant({
        rootKeyPath: await rootKeyPath(),
        subjectPublicKey: "node_abc",
        executors: ["fake"],
        ttlSeconds: 60,
      }),
    ).rejects.toThrow(/--subject must be 64 lowercase hex/);
  });

  it("refuses a grant that names no executor", async () => {
    await expect(
      issueGrant({
        rootKeyPath: await rootKeyPath(),
        subjectPublicKey: SUBJECT,
        executors: [],
        ttlSeconds: 60,
      }),
    ).rejects.toThrow(/--executors must name at least one/);
  });

  it("refuses a lifetime the verifier would reject anyway", async () => {
    // Checked here as well as at admission so an operator finds out when they
    // mint the grant, not when a node refuses it.
    await expect(
      issueGrant({
        rootKeyPath: await rootKeyPath(),
        subjectPublicKey: SUBJECT,
        executors: ["fake"],
        ttlSeconds: MAX_GRANT_TTL_MS / 1_000 + 1,
      }),
    ).rejects.toThrow(/must not exceed/);
  });

  it.each([0, -1])("refuses a ttl of %s", async (ttlSeconds) => {
    await expect(
      issueGrant({
        rootKeyPath: await rootKeyPath(),
        subjectPublicKey: SUBJECT,
        executors: ["fake"],
        ttlSeconds,
      }),
    ).rejects.toThrow(/positive integer/);
  });

  it("stamps the requested lifetime", async () => {
    const now = 1_700_000_000_000;
    const grant = await issueGrant({
      rootKeyPath: await rootKeyPath(),
      subjectPublicKey: SUBJECT,
      executors: ["ollama"],
      ttlSeconds: 3_600,
      now,
    });

    expect(grant.issuedAtMs).toBe(now);
    expect(grant.expiresAtMs).toBe(now + 3_600_000);
    expect(grant.scopes).toEqual({ executors: ["ollama"], checkpointPush: false });
  });
});

describe("resolveGrantTtlSeconds", () => {
  it("prefers the flag, then the environment, then the default", () => {
    expect(resolveGrantTtlSeconds("60", { MESH_GRANT_TTL_SECONDS: "120" })).toBe(60);
    expect(resolveGrantTtlSeconds(undefined, { MESH_GRANT_TTL_SECONDS: "120" })).toBe(120);
    expect(resolveGrantTtlSeconds(undefined, {})).toBe(DEFAULT_GRANT_TTL_SECONDS);
  });

  it("refuses a value that is not a positive integer instead of falling back", () => {
    // Quietly issuing a week-long grant when someone asked for an hour is the
    // wrong kind of helpful.
    for (const bad of ["abc", "0", "-5", "1.5"]) {
      expect(() => resolveGrantTtlSeconds(bad)).toThrow(/positive integer/);
    }
  });

  it("treats an empty value as unset", () => {
    expect(resolveGrantTtlSeconds(undefined, { MESH_GRANT_TTL_SECONDS: "  " })).toBe(
      DEFAULT_GRANT_TTL_SECONDS,
    );
  });
});

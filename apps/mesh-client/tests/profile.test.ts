import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { issueNodeProfile } from "@mesh/attest";
import { createWebCryptoIdentity } from "@mesh/identity";
import type { SignedNodeProfile } from "@mesh/protocol";
import { type RunningNode, startNode } from "mesh-node";
import { afterEach, describe, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";
import { fetchNodeProfile, formatNodeProfile } from "../src/profile.js";

let running: RunningNode | null = null;
let dataDir: string | null = null;
let stub: Server | null = null;

afterEach(async () => {
  await running?.stop();
  running = null;
  if (dataDir !== null) {
    await rm(dataDir, { recursive: true, force: true });
    dataDir = null;
  }
  if (stub !== null) {
    await new Promise<void>((resolve) => defined(stub).close(() => resolve()));
    stub = null;
  }
});

async function startTestNode(): Promise<RunningNode> {
  dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-profile-${randomBytes(4).toString("hex")}-`),
  );
  running = await startNode({ port: 0, dataDir });
  return running;
}

async function startStub(body: unknown): Promise<string> {
  stub = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  const port = await new Promise<number>((resolve) => {
    defined(stub).listen(0, "127.0.0.1", () => {
      const address = defined(stub).address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
  return `http://127.0.0.1:${port}`;
}

async function signedProfile(): Promise<SignedNodeProfile> {
  return issueNodeProfile({
    identity: await createWebCryptoIdentity(),
    trustProfile: "owned",
    executors: ["fake"],
  });
}

describe("fetchNodeProfile", () => {
  it("returns a running node's verified profile", async () => {
    const node = await startTestNode();

    const profile = await fetchNodeProfile(node.baseUrl);

    expect(profile.nodeId).toBe(node.nodeId);
    expect(profile.protocol).toBe("mesh/1");
    expect(profile.executors).toEqual(["fake"]);
    expect(profile.expiresAtMs).toBeGreaterThan(Date.now());
  });

  it("tolerates a trailing slash on the url", async () => {
    const node = await startTestNode();

    await expect(fetchNodeProfile(`${node.baseUrl}/`)).resolves.toMatchObject({
      nodeId: node.nodeId,
    });
  });

  it("refuses a profile whose signature does not cover what it says", async () => {
    const profile = await signedProfile();
    const url = await startStub({ ...profile, executors: ["ollama"] });

    await expect(fetchNodeProfile(url)).rejects.toThrow(/INVALID_SIGNATURE/);
  });

  it("refuses an expired profile", async () => {
    const identity = await createWebCryptoIdentity();
    const url = await startStub(
      await issueNodeProfile({
        identity,
        trustProfile: "owned",
        executors: ["fake"],
        nowMs: 0,
        ttlMs: 1,
      }),
    );

    await expect(fetchNodeProfile(url)).rejects.toThrow(/EXPIRED/);
  });

  it("refuses a body that is not a profile", async () => {
    const url = await startStub({ hello: "world" });

    await expect(fetchNodeProfile(url)).rejects.toThrow(/SCHEMA_INVALID/);
  });

  it("rejects when no node is listening at the url", async () => {
    const node = await startTestNode();
    const deadUrl = node.baseUrl;
    await node.stop();
    running = null;

    await expect(fetchNodeProfile(deadUrl)).rejects.toThrow();
  });
});

describe("formatNodeProfile", () => {
  it("labels trustProfile as self-declared and never claims more than it verified", async () => {
    const summary = formatNodeProfile(await signedProfile());

    expect(summary).toContain("trust:       owned (self-declared)");
    expect(summary).toContain("signature:   verified");
    expect(summary).not.toContain("models:");
  });
});

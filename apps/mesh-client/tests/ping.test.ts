import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type RunningNode, startNode } from "mesh-node";
import { afterEach, describe, expect, it } from "vitest";
import { ping, pingDetailed } from "../src/ping.js";

let running: RunningNode | null = null;
let dataDir: string | null = null;

afterEach(async () => {
  await running?.stop();
  running = null;
  if (dataDir !== null) {
    await rm(dataDir, { recursive: true, force: true });
    dataDir = null;
  }
});

async function startTestNode(): Promise<RunningNode> {
  dataDir = await mkdtemp(path.join(os.tmpdir(), `mesh-cli-${randomBytes(4).toString("hex")}-`));
  running = await startNode({ port: 0, dataDir });
  return running;
}

describe("ping", () => {
  it("returns PONG! from a node started on an ephemeral port", async () => {
    const node = await startTestNode();

    await expect(ping(node.baseUrl)).resolves.toBe("PONG!");
  });

  it("rejects when no node is listening at the url", async () => {
    const node = await startTestNode();
    const deadUrl = node.baseUrl;
    await node.stop();
    running = null;

    await expect(ping(deadUrl)).rejects.toThrow();
  });
});

describe("pingDetailed", () => {
  it("returns ok:true, PONG!, rttMs >= 0, and nodeId matching the node", async () => {
    const node = await startTestNode();

    const result = await pingDetailed(node.baseUrl);

    expect(result.ok).toBe(true);
    expect(result.text).toBe("PONG!");
    expect(result.rttMs).toBeGreaterThanOrEqual(0);
    expect(result.nodeId).toBe(node.nodeId);
  });

  it("rejects when no node is listening at the url", async () => {
    const node = await startTestNode();
    const deadUrl = node.baseUrl;
    await node.stop();
    running = null;

    await expect(pingDetailed(deadUrl)).rejects.toThrow();
  });
});

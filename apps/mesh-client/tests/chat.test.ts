import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startNode, type RunningNode } from "mesh-node";
import { afterEach, describe, expect, it } from "vitest";
import { chat } from "../src/chat.js";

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

async function startFakeNode(): Promise<RunningNode> {
  dataDir = await mkdtemp(path.join(os.tmpdir(), `mesh-chat-${randomBytes(4).toString("hex")}-`));
  running = await startNode({ port: 0, dataDir });
  return running;
}

describe("chat", () => {
  it("streams tokens for a prompt and returns the joined text", async () => {
    const node = await startFakeNode();

    const answer = await chat({ url: node.baseUrl, message: "hello world" });

    expect(answer).toContain("hello");
    expect(answer).toContain("world");
  });

  it("rejects when the node fails the request", async () => {
    const node = await startFakeNode();
    const deadUrl = node.baseUrl;
    await node.stop();
    running = null;

    await expect(chat({ url: deadUrl, message: "hello" })).rejects.toThrow();
  });
});

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startNode, type RunningNode } from "mesh-node";
import { afterEach, describe, expect, it } from "vitest";
import { chat } from "../src/chat.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()!.stop().catch(() => {});
  }
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

async function startFakeNode(
  peers: { baseUrl: string; trustProfile?: "owned" | "public" }[] = [],
): Promise<RunningNode> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-chat-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  const node = await startNode({ port: 0, dataDir, peers });
  running.push(node);
  return node;
}

describe("chat", () => {
  it("streams tokens for a prompt and returns the joined text", async () => {
    const node = await startFakeNode();

    const answer = await chat({ url: node.baseUrl, message: "hello world" });

    expect(answer).toContain("hello");
    expect(answer).toContain("world");
  });

  it("refuses to let a private prompt reach a public peer", async () => {
    const node = await startFakeNode([
      { baseUrl: "http://public.example:8790", trustProfile: "public" },
    ]);

    await expect(
      chat({ url: node.baseUrl, message: "secret", private: true }),
    ).rejects.toThrow(/POLICY_DENY/);
  });

  it("sends a non-private prompt to a public peer", async () => {
    const worker = await startFakeNode();
    const gateway = await startFakeNode([
      { baseUrl: worker.baseUrl, trustProfile: "public" },
    ]);

    await expect(chat({ url: gateway.baseUrl, message: "hello" })).resolves.toContain(
      "hello",
    );
  });

  it("rejects when the node fails the request", async () => {
    const node = await startFakeNode();
    const deadUrl = node.baseUrl;
    await node.stop();
    running.pop();

    await expect(chat({ url: deadUrl, message: "hello" })).rejects.toThrow();
  });
});

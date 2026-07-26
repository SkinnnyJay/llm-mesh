import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startNode, type RunningNode } from "mesh-node";
import { afterEach, describe, expect, it } from "vitest";
import { chat } from "../src/chat.js";
import { fetchCheckpoint, rehydrate } from "../src/failover.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()!.stop();
  }
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

async function startFakeNode(): Promise<RunningNode> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-failover-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  const node = await startNode({ port: 0, dataDir });
  running.push(node);
  return node;
}

describe("fetchCheckpoint", () => {
  it("returns the signed checkpoint for a session the node executed", async () => {
    const node = await startFakeNode();
    const sessionId = `session_${randomUUID()}`;
    await chat({ url: node.baseUrl, message: "hello world", sessionId });

    const checkpoint = await fetchCheckpoint(node.baseUrl, sessionId);

    expect(checkpoint).toMatchObject({
      protocol: "mesh/1",
      sessionId,
      version: 1,
      recentMessages: [
        { role: "user", text: "hello world" },
        { role: "assistant", text: "hello world" },
      ],
    });
    expect(checkpoint?.signature).toMatch(/^[0-9a-f]+$/);
  });

  it("returns null when the node has no checkpoint for the session", async () => {
    const node = await startFakeNode();

    await expect(fetchCheckpoint(node.baseUrl, "session_unknown")).resolves.toBeNull();
  });
});

describe("rehydrate", () => {
  it("moves a session onto a node that never executed it", async () => {
    const source = await startFakeNode();
    const sessionId = `session_${randomUUID()}`;
    await chat({ url: source.baseUrl, message: "hello world", sessionId });
    const checkpoint = (await fetchCheckpoint(source.baseUrl, sessionId))!;

    const target = await startFakeNode();
    await rehydrate(target.baseUrl, checkpoint);

    await expect(fetchCheckpoint(target.baseUrl, sessionId)).resolves.toEqual(checkpoint);
  });

  it("rejects a checkpoint whose signature no longer covers its contents", async () => {
    const source = await startFakeNode();
    const sessionId = `session_${randomUUID()}`;
    await chat({ url: source.baseUrl, message: "hello world", sessionId });
    const checkpoint = (await fetchCheckpoint(source.baseUrl, sessionId))!;
    const target = await startFakeNode();

    await expect(
      rehydrate(target.baseUrl, {
        ...checkpoint,
        recentMessages: [{ role: "user", text: "tampered" }],
      }),
    ).rejects.toThrow(/INVALID_SIGNATURE/);
  });
});

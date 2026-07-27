/**
 * T1 gate — checkpoint continuation against a real model.
 *
 * A checkpoint carries no executor state (ADR 0001 §5), so continuation is the
 * recent window being re-sent as chat history. This proves the honest version
 * of that claim end to end: a fact stated on node A is still answerable by a
 * fresh node B that only ever saw A's signed checkpoint.
 *
 * Opt-in: needs `MESH_OLLAMA_LIVE=1` and a reachable daemon; skipped otherwise.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chat, fetchCheckpoint, rehydrate } from "../../apps/mesh-client/src/index.js";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const ollamaUrl = process.env.MESH_OLLAMA_URL ?? "http://127.0.0.1:11434";

async function probeInstalledModel(): Promise<string | null> {
  try {
    const response = await fetch(`${ollamaUrl}/api/tags`, {
      signal: AbortSignal.timeout(1_000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { models?: ReadonlyArray<{ name?: unknown }> };
    const name = body.models?.[0]?.name;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

const probedModel = process.env.MESH_OLLAMA_LIVE === "1" ? await probeInstalledModel() : null;
const model = process.env.MESH_OLLAMA_MODEL ?? probedModel;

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

async function tempDataDir(): Promise<string> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-t1-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

async function start(): Promise<RunningNode> {
  const node = await startNode({
    port: 0,
    dataDir: await tempDataDir(),
    executor: "ollama",
    ollamaUrl,
    model: model!,
  });
  running.push(node);
  return node;
}

async function kill(node: RunningNode): Promise<void> {
  await node.stop();
  running.splice(running.indexOf(node), 1);
}

describe.skipIf(probedModel === null)("T1 gate — real-model continuation across a kill", () => {
  it(
    "answers a fact from before the kill on a node that only holds the checkpoint",
    async () => {
      const sessionId = `session_${randomUUID()}`;
      const nodeA = await start();

      await chat({
        url: nodeA.baseUrl,
        message:
          "Remember this fact for later: my cat is named Wintermute. Reply with just: ok",
        sessionId,
      });
      await chat({
        url: nodeA.baseUrl,
        message: "Reply with just: still here",
        sessionId,
      });

      const checkpoint = await fetchCheckpoint(nodeA.baseUrl, sessionId);
      expect(checkpoint?.recentMessages.length).toBe(4);

      await kill(nodeA);

      const nodeB = await start();
      await rehydrate(nodeB.baseUrl, checkpoint!);

      const answer = await chat({
        url: nodeB.baseUrl,
        message: "What is my cat's name? Reply with only the name.",
        sessionId,
      });

      expect(answer.toLowerCase()).toContain("wintermute");
    },
    300_000,
  );
});

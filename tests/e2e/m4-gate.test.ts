/**
 * M4 gate (F6) — kill-node failover across real HTTP nodes:
 *   chat on B → export signed checkpoint → B dies → rehydrate on A → continue
 *
 * F6: the session survives the node; no acknowledged output is duplicated
 * F4: a checkpoint that disagrees with local policy is refused (POLICY_DENY)
 */

import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MeshErrorCode, asSessionId } from "@mesh/domain";
import { computePolicyDigest } from "@mesh/protocol";
import { createSqliteSessionStore } from "@mesh/session-sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { chat, fetchCheckpoint, rehydrate } from "../../apps/mesh-client/src/index.js";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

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
    path.join(os.tmpdir(), `mesh-m4-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

async function start(dataDir: string): Promise<RunningNode> {
  const node = await startNode({ port: 0, dataDir });
  running.push(node);
  return node;
}

/** Stops a node and forgets it, so cleanup does not stop it twice. */
async function kill(node: RunningNode): Promise<void> {
  await node.stop();
  running.splice(running.indexOf(node), 1);
}

/** Writes a session record into a node's store before that node starts. */
async function seedSession(
  dataDir: string,
  sessionId: string,
  policyDigest: string,
): Promise<void> {
  const store = createSqliteSessionStore(path.join(dataDir, "sessions.sqlite"));
  try {
    const saved = await store.put(
      {
        sessionId: asSessionId(sessionId),
        version: 1,
        policyDigest,
        recentMessages: [{ role: "user", text: "local only" }],
        updatedAtMs: Date.now(),
      },
      0,
    );
    expect(saved.ok).toBe(true);
  } finally {
    store.close();
  }
}

describe("M4 gate — kill-node checkpoint failover", () => {
  it("F6: chat on B, kill B, continue the same session on a fresh A", async () => {
    const sessionId = `session_${randomUUID()}`;
    const nodeB = await start(await tempDataDir());

    const firstAnswer = await chat({
      url: nodeB.baseUrl,
      message: "hello world",
      sessionId,
    });
    expect(firstAnswer).toBe("hello world");

    const checkpoint = await fetchCheckpoint(nodeB.baseUrl, sessionId);
    const bNodeId = (await (await fetch(`${nodeB.baseUrl}/health`)).json()) as {
      nodeId: string;
    };
    expect(checkpoint).toMatchObject({
      protocol: "mesh/1",
      sessionId,
      version: 1,
      issuerNodeId: bNodeId.nodeId,
      recentMessages: [
        { role: "user", text: "hello world" },
        { role: "assistant", text: "hello world" },
      ],
    });
    expect(checkpoint?.issuerPublicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(checkpoint?.signature).toMatch(/^[0-9a-f]{128}$/);

    await kill(nodeB);
    await expect(chat({ url: nodeB.baseUrl, message: "next turn", sessionId })).rejects.toThrow();

    const dataDirA = await tempDataDir();
    const nodeA = await start(dataDirA);
    await rehydrate(nodeA.baseUrl, checkpoint!);

    const secondAnswer = await chat({
      url: nodeA.baseUrl,
      message: "next turn",
      sessionId,
    });
    expect(secondAnswer).toBe("next turn");

    // Policy travelled with the session and was not renegotiated on failover,
    // and the acknowledged first turn appears exactly once.
    const continued = await fetchCheckpoint(nodeA.baseUrl, sessionId);
    expect(continued).toMatchObject({
      sessionId,
      version: 2,
      policyDigest: checkpoint!.policyDigest,
      issuerNodeId: (
        (await (await fetch(`${nodeA.baseUrl}/health`)).json()) as { nodeId: string }
      ).nodeId,
      recentMessages: [
        { role: "user", text: "hello world" },
        { role: "assistant", text: "hello world" },
        { role: "user", text: "next turn" },
        { role: "assistant", text: "next turn" },
      ],
    });

    await kill(nodeA);
    const storeA = createSqliteSessionStore(path.join(dataDirA, "sessions.sqlite"));
    try {
      const record = await storeA.get(asSessionId(sessionId));
      expect(record?.recentMessages).toEqual(continued!.recentMessages);
      expect(record?.policyDigest).toBe(checkpoint!.policyDigest);
    } finally {
      storeA.close();
    }
  });

  it("F4: a node refuses a checkpoint that disagrees with its local session policy", async () => {
    const sessionId = `session_${randomUUID()}`;
    const nodeB = await start(await tempDataDir());
    await chat({ url: nodeB.baseUrl, message: "hello world", sessionId });
    const checkpoint = (await fetchCheckpoint(nodeB.baseUrl, sessionId))!;

    // A already holds this session under a different policy than B's checkpoint.
    const dataDirA = await tempDataDir();
    await seedSession(dataDirA, sessionId, await computePolicyDigest({ localOnly: true }));
    const nodeA = await start(dataDirA);

    const response = await fetch(`${nodeA.baseUrl}/v1/sessions/rehydrate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(checkpoint),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: MeshErrorCode.PolicyDeny },
    });
    await expect(rehydrate(nodeA.baseUrl, checkpoint)).rejects.toThrow(/POLICY_DENY/);
  });
});

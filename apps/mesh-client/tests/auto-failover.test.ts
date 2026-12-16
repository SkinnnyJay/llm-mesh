import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type RunningNode, startNode } from "mesh-node";
import { afterEach, describe, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";
import { chatWithFailover } from "../src/auto-failover.js";
import { fetchCheckpoint } from "../src/failover.js";

const running: RunningNode[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await defined(running.pop())
      .stop()
      .catch(() => {});
  }
  while (tmpDirs.length > 0) {
    await rm(defined(tmpDirs.pop()), { recursive: true, force: true });
  }
});

async function startFakeNode(
  options: Partial<Parameters<typeof startNode>[0]> = {},
): Promise<RunningNode> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-af-${randomBytes(4).toString("hex")}-`),
  );
  tmpDirs.push(dataDir);
  const node = await startNode({ port: 0, dataDir, ...options });
  running.push(node);
  return node;
}

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-af-state-${randomBytes(4).toString("hex")}-`),
  );
  tmpDirs.push(dir);
  return dir;
}

function forget(node: RunningNode): void {
  const idx = running.indexOf(node);
  if (idx !== -1) running.splice(idx, 1);
}

describe("chatWithFailover", () => {
  it("rejects a traversal session id before using the checkpoint cache", async () => {
    await expect(
      chatWithFailover({
        urls: ["http://127.0.0.1:1"],
        message: "hello",
        sessionId: "../../outside",
        stateDir: await makeTmpDir(),
      }),
    ).rejects.toThrow(/invalid session id.*checkpoint cache/i);
  });

  it("returns the answer when the primary node is healthy", async () => {
    const node = await startFakeNode();
    const sessionId = `session_${randomUUID()}`;

    const answer = await chatWithFailover({
      urls: [node.baseUrl],
      message: "hello world",
      sessionId,
    });

    expect(answer).toContain("hello");
    expect(answer).toContain("world");
  });

  it.skipIf(process.platform === "win32")(
    "saves a checkpoint cache with owner-only permissions",
    async () => {
      const node = await startFakeNode();
      const sessionId = `session_${randomUUID()}`;
      const stateDir = await makeTmpDir();

      await chatWithFailover({ urls: [node.baseUrl], message: "hello", sessionId, stateDir });

      const cpFile = path.join(stateDir, "checkpoints", `${sessionId}.json`);
      const raw = await readFile(cpFile, "utf8");
      const cp = JSON.parse(raw) as { sessionId: string; protocol: string };
      expect(cp.sessionId).toBe(sessionId);
      expect(cp.protocol).toBe("mesh/1");
      expect((await stat(cpFile)).mode & 0o777).toBe(0o600);
    },
  );

  it("continues on a fallback node when primary is dead (checkpoint cached in stateDir)", async () => {
    const nodeB = await startFakeNode();
    const nodeC = await startFakeNode();
    const sessionId = `session_${randomUUID()}`;
    const stateDir = await makeTmpDir();

    const firstAnswer = await chatWithFailover({
      urls: [nodeB.baseUrl, nodeC.baseUrl],
      message: "hello world",
      sessionId,
      stateDir,
    });
    expect(firstAnswer).toContain("hello");

    await nodeB.stop();
    forget(nodeB);

    const secondAnswer = await chatWithFailover({
      urls: [nodeB.baseUrl, nodeC.baseUrl],
      message: "next turn",
      sessionId,
      stateDir,
    });
    expect(secondAnswer).toContain("next");

    const checkpoint = await fetchCheckpoint(nodeC.baseUrl, sessionId);
    expect(checkpoint).toMatchObject({
      protocol: "mesh/1",
      sessionId,
      recentMessages: expect.arrayContaining([
        { role: "user", text: "hello world" },
        { role: "assistant", text: "hello world" },
        { role: "user", text: "next turn" },
        { role: "assistant", text: "next turn" },
      ]),
    });
  });

  it("throws a clear error when primary is dead and no checkpoint is available", async () => {
    const nodeB = await startFakeNode();
    const deadUrl = nodeB.baseUrl;
    await nodeB.stop();
    forget(nodeB);

    await expect(
      chatWithFailover({
        urls: [deadUrl],
        message: "hello",
        sessionId: `session_${randomUUID()}`,
      }),
    ).rejects.toThrow(/unreachable.*no checkpoint/i);
  });

  it("ignores a corrupted local checkpoint cache", async () => {
    const fallback = await startFakeNode();
    const stateDir = await makeTmpDir();
    const sessionId = `session_${randomUUID()}`;
    const checkpointDir = path.join(stateDir, "checkpoints");
    await mkdir(checkpointDir, { recursive: true });
    await writeFile(
      path.join(checkpointDir, `${sessionId}.json`),
      '{"not":"a checkpoint"}',
      "utf8",
    );

    await expect(
      chatWithFailover({
        urls: ["http://127.0.0.1:1", fallback.baseUrl],
        message: "next turn",
        sessionId,
        stateDir,
      }),
    ).rejects.toThrow(/unreachable.*no checkpoint/i);

    expect(await fetchCheckpoint(fallback.baseUrl, sessionId)).toBeNull();
  });

  it("does not try a fallback when the primary refuses the work on policy", async () => {
    const publicWorker = await startFakeNode();
    const gateway = await startFakeNode({
      peers: [{ baseUrl: publicWorker.baseUrl, trustProfile: "public" }],
    });
    const fallback = await startFakeNode();
    const sessionId = `session_${randomUUID()}`;
    const stateDir = await makeTmpDir();

    await chatWithFailover({
      urls: [gateway.baseUrl, fallback.baseUrl],
      message: "hello world",
      sessionId,
      stateDir,
    });

    await expect(
      chatWithFailover({
        urls: [gateway.baseUrl, fallback.baseUrl],
        message: "the launch codes",
        sessionId,
        private: true,
        stateDir,
      }),
    ).rejects.toThrow(/POLICY_DENY/);

    expect(await fetchCheckpoint(fallback.baseUrl, sessionId)).toBeNull();
  }, 30_000);

  it("throws when dead primary + all fallbacks also fail", async () => {
    const nodeB = await startFakeNode();
    const deadUrl = nodeB.baseUrl;
    const deadFallback = "http://127.0.0.1:1";
    const sessionId = `session_${randomUUID()}`;
    const stateDir = await makeTmpDir();

    await chatWithFailover({ urls: [deadUrl], message: "hello", sessionId, stateDir });
    await nodeB.stop();
    forget(nodeB);

    await expect(
      chatWithFailover({ urls: [deadUrl, deadFallback], message: "next", sessionId, stateDir }),
    ).rejects.toThrow(/all fallback nodes failed/i);
  });
});

describe("chatWithFailover checkpoint cache", () => {
  it("has the cache on disk by the time it returns", async () => {
    const node = await startFakeNode();
    const stateDir = await makeTmpDir();
    const sessionId = "session_sync_cache";

    await chatWithFailover({
      urls: [node.baseUrl],
      message: "first turn",
      sessionId,
      stateDir,
    });

    const raw = await readFile(path.join(stateDir, "checkpoints", `${sessionId}.json`), "utf8");
    expect((JSON.parse(raw) as { sessionId: string }).sessionId).toBe(sessionId);
  });
});

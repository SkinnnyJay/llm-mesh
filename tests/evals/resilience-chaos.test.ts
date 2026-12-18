import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defined } from "@mesh/domain";
import type { SessionCheckpoint } from "@mesh/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { chat, chatWithFailover, fetchCheckpoint } from "../../apps/mesh-client/src/index.js";
import { type RunningNode, startNode } from "../../apps/mesh-node/src/start.js";

const LIVE = process.env.MESH_CLI_AGENT_LIVE === "1";
const AGENT = (process.env.MESH_CLI_AGENT_NAME ?? "claude") as "claude" | "codex" | "cursor";

const FAILOVER_BUDGET_MS = 5_000;
const NODE_BOOT_BUDGET_MS = 5_000;
const UNAVAILABLE_BUDGET_MS = 5_000;

const running: RunningNode[] = [];
const dataDirs: string[] = [];

async function stopNodes(): Promise<void> {
  while (running.length > 0) {
    await defined(running.pop()).stop();
  }
}

afterEach(async () => {
  await stopNodes();
  while (dataDirs.length > 0) {
    await rm(defined(dataDirs.pop()), { recursive: true, force: true });
  }
});

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-eval-${label}-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dir);
  return dir;
}

function executorOpts(dataDir: string): Parameters<typeof startNode>[0] {
  if (!LIVE) {
    return { port: 0, dataDir };
  }
  return {
    port: 0,
    dataDir,
    executor: "cli-agent",
    cliAgentAgent: AGENT,
    cliAgentWorkspaceRoot: dataDir,
    cliAgentTimeoutSeconds: AGENT === "cursor" ? 180 : 120,
    allowCliAgentPublic: true,
  };
}

async function start(options: Parameters<typeof startNode>[0]): Promise<RunningNode> {
  const node = await startNode(options);
  running.push(node);
  return node;
}

async function kill(node: RunningNode): Promise<void> {
  await node.stop();
  const idx = running.indexOf(node);
  if (idx >= 0) running.splice(idx, 1);
}

async function waitForCachedCheckpoint(
  stateDir: string,
  sessionId: string,
): Promise<SessionCheckpoint> {
  const file = path.join(stateDir, "checkpoints", `${sessionId}.json`);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      return JSON.parse(await readFile(file, "utf8")) as SessionCheckpoint;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== undefined && code !== "ENOENT") {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`no cached checkpoint for ${sessionId} in ${stateDir}`);
}

function userMessages(messages: readonly { role: string; text: string }[]): string[] {
  return messages.filter((m) => m.role === "user").map((m) => m.text);
}

async function expectAnswer(promise: Promise<string>, expected: string): Promise<string> {
  const answer = await promise;
  if (LIVE) {
    expect(answer.trim().length).toBeGreaterThan(0);
  } else {
    expect(answer).toBe(expected);
  }
  return answer;
}

const suiteTimeout = LIVE ? 180_000 : 30_000;

describe("evals — resilience timing + revive (C2–C5)", () => {
  it("kill N3; N1 hand-over to N2 under timing budget", { timeout: suiteTimeout }, async () => {
    const dirN2 = await tempDir("n2");
    const n2 = await start(executorOpts(dirN2));
    const n3 = await start(executorOpts(await tempDir("n3")));
    const n1 = await start({
      ...executorOpts(await tempDir("n1")),
      peers: [{ baseUrl: n3.baseUrl }, { baseUrl: n2.baseUrl }],
    });

    const sessionId = "eval-c2";
    const stateDir = await tempDir("client");
    await expectAnswer(
      chat({ url: n1.baseUrl, message: "turn one", sessionId, stateDir }),
      "turn one",
    );
    await kill(n3);

    const t0 = performance.now();
    await expectAnswer(
      chat({ url: n1.baseUrl, message: "turn two", sessionId, stateDir }),
      "turn two",
    );
    const failoverMs = performance.now() - t0;
    if (!LIVE) {
      expect(failoverMs).toBeLessThan(FAILOVER_BUDGET_MS);
    }

    const onN2 = await fetchCheckpoint(n2.baseUrl, sessionId);
    expect(onN2).not.toBeNull();
    expect(userMessages(defined(onN2).recentMessages)).toEqual(["turn one", "turn two"]);
  });

  it("revive N3 (same dataDir); transcript continues on N2", {
    timeout: suiteTimeout,
  }, async () => {
    const dirN2 = await tempDir("n2");
    const dirN3 = await tempDir("n3");
    const n2 = await start(executorOpts(dirN2));
    let n3 = await start(executorOpts(dirN3));
    const n1 = await start({
      ...executorOpts(await tempDir("n1")),
      peers: [{ baseUrl: n3.baseUrl }, { baseUrl: n2.baseUrl }],
    });

    const sessionId = "eval-c3";
    const stateDir = await tempDir("client");
    await expectAnswer(
      chat({ url: n1.baseUrl, message: "turn one", sessionId, stateDir }),
      "turn one",
    );
    await kill(n3);
    await expectAnswer(
      chat({ url: n1.baseUrl, message: "turn two", sessionId, stateDir }),
      "turn two",
    );

    const t0 = performance.now();
    n3 = await start(executorOpts(dirN3));
    const bootMs = performance.now() - t0;
    if (!LIVE) {
      expect(bootMs).toBeLessThan(NODE_BOOT_BUDGET_MS);
    }
    expect(n3.baseUrl).toMatch(/^http:/);

    await expectAnswer(
      chat({ url: n1.baseUrl, message: "turn three", sessionId, stateDir }),
      "turn three",
    );
    const onN2 = await fetchCheckpoint(n2.baseUrl, sessionId);
    expect(onN2).not.toBeNull();
    expect(userMessages(defined(onN2).recentMessages)).toEqual([
      "turn one",
      "turn two",
      "turn three",
    ]);
  });

  it("both workers dead → EXECUTOR_UNAVAILABLE under budget", {
    timeout: suiteTimeout,
  }, async () => {
    const n2 = await start(executorOpts(await tempDir("n2")));
    const n3 = await start(executorOpts(await tempDir("n3")));
    const n1 = await start({
      ...executorOpts(await tempDir("n1")),
      peers: [{ baseUrl: n3.baseUrl }, { baseUrl: n2.baseUrl }],
    });

    const sessionId = "eval-c4";
    const stateDir = await tempDir("client");
    await expectAnswer(
      chat({ url: n1.baseUrl, message: "turn one", sessionId, stateDir }),
      "turn one",
    );
    await kill(n3);
    await kill(n2);

    const t0 = performance.now();
    await expect(
      chat({ url: n1.baseUrl, message: "turn two", sessionId, stateDir }),
    ).rejects.toThrow(/EXECUTOR_UNAVAILABLE/);
    const elapsed = performance.now() - t0;
    if (!LIVE) {
      expect(elapsed).toBeLessThan(UNAVAILABLE_BUDGET_MS);
    }
  });

  it("kill N1; client fails; revive N1; chat works", { timeout: suiteTimeout }, async () => {
    const n2 = await start(executorOpts(await tempDir("n2")));
    const n3 = await start(executorOpts(await tempDir("n3")));
    const dirN1 = await tempDir("n1");
    let n1 = await start({
      ...executorOpts(dirN1),
      peers: [{ baseUrl: n3.baseUrl }, { baseUrl: n2.baseUrl }],
    });
    const n1Url = n1.baseUrl;

    await expectAnswer(
      chat({ url: n1Url, message: "before kill", sessionId: "eval-c5a" }),
      "before kill",
    );
    await kill(n1);

    await expect(
      chat({ url: n1Url, message: "while down", sessionId: "eval-c5b" }),
    ).rejects.toThrow(/fetch failed|ECONNREFUSED|ENOTFOUND|network/i);

    await expect(fetch(`${n2.baseUrl}/health`)).resolves.toMatchObject({ ok: true });
    await expect(fetch(`${n3.baseUrl}/health`)).resolves.toMatchObject({ ok: true });

    const t0 = performance.now();
    n1 = await start({
      ...executorOpts(dirN1),
      peers: [{ baseUrl: n3.baseUrl }, { baseUrl: n2.baseUrl }],
    });
    const bootMs = performance.now() - t0;
    if (!LIVE) {
      expect(bootMs).toBeLessThan(NODE_BOOT_BUDGET_MS);
    }

    await expectAnswer(
      chat({ url: n1.baseUrl, message: "after revive", sessionId: "eval-c5c" }),
      "after revive",
    );
  });

  it("client failover timing after N3 kill (budget only)", { timeout: suiteTimeout }, async () => {
    const n2 = await start(executorOpts(await tempDir("n2")));
    const n3 = await start(executorOpts(await tempDir("n3")));
    const stateDir = await tempDir("client-state");
    const sessionId = "eval-c2b";
    const urls = [n3.baseUrl, n2.baseUrl];

    await expectAnswer(
      chatWithFailover({ urls, message: "turn one", sessionId, stateDir }),
      "turn one",
    );
    await waitForCachedCheckpoint(stateDir, sessionId);
    await kill(n3);

    const t0 = performance.now();
    await expectAnswer(
      chatWithFailover({ urls, message: "turn two", sessionId, stateDir }),
      "turn two",
    );
    if (!LIVE) {
      expect(performance.now() - t0).toBeLessThan(FAILOVER_BUDGET_MS);
    }
  });
});

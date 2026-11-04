/**
 * Logging gate — file logs are opt-in, one markdown file per process, and they
 * carry operational events without ever carrying prompt or answer text.
 *
 * L1: gateway/worker/client each get their own .md with the expected events
 * L2: no file is written unless a log directory is named
 * L3: a policy denial is recorded with its error code, not the prompt
 * L4: an exhausted peer list is recorded as peer.unavailable
 * L5: failover records checkpoint.handover on the gateway and
 *     checkpoint.rehydrated on the peer that takes over
 * L6: the client records client.failover when it switches nodes itself
 * L7: MESH_LOG_DIR alone turns logs on for the real CLIs, and the terminal
 *     still shows human output only
 */

import { randomBytes } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "@mesh/logging";
import { afterEach, describe, expect, it } from "vitest";
import { chat, chatWithFailover } from "../../apps/mesh-client/src/index.js";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const nodeCli = path.join(repoRoot, "apps/mesh-node/dist/cli.js");
const clientCli = path.join(repoRoot, "apps/mesh-client/dist/cli.js");

/** Distinctive enough that a substring search proves it never leaked. */
const SECRET_PROMPT = "zebra-orbit-9f3c launch code";
const ISO_HEADING = /^## \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z {2}[A-Z]+ {2}\S+$/m;

const running: RunningNode[] = [];
const tempDirs: string[] = [];

async function stopNodes(): Promise<void> {
  while (running.length > 0) await running.pop()!.stop();
}

afterEach(async () => {
  await stopNodes();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function start(options: Parameters<typeof startNode>[0]): Promise<RunningNode> {
  const node = await startNode(options);
  running.push(node);
  return node;
}

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-log-${label}-${randomBytes(4).toString("hex")}-`),
  );
  tempDirs.push(dir);
  return dir;
}

async function kill(node: RunningNode): Promise<void> {
  await node.stop();
  running.splice(running.indexOf(node), 1);
}

async function readLogFile(logDir: string, name: string): Promise<string> {
  return readFile(path.join(logDir, `${name}.md`), "utf8");
}

/** chatWithFailover caches the checkpoint after it returns the answer. */
async function waitForCachedCheckpoint(
  stateDir: string,
  sessionId: string,
): Promise<void> {
  const file = path.join(stateDir, "checkpoints", `${sessionId}.json`);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await readFile(file, "utf8");
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`no cached checkpoint for ${sessionId} in ${stateDir}`);
}

function events(markdown: string): string[] {
  return [...markdown.matchAll(/^## \S+ {2}[A-Z]+ {2}(\S+)$/gm)].map((match) => match[1]!);
}

describe("logging gate — markdown audit files without prompt text", () => {
  it("L1: writes one file per process with the expected events", { timeout: 20_000 }, async () => {
    const logDir = await tempDir("l1");
    const worker = await start({
      port: 0,
      dataDir: await tempDir("worker"),
      logger: createLogger({ logDir, name: "node-worker" }),
    });
    const gateway = await start({
      port: 0,
      dataDir: await tempDir("gateway"),
      peers: [{ baseUrl: worker.baseUrl }],
      logger: createLogger({ logDir, name: "node-gateway" }),
    });

    const sessionId = "e2e-logging-happy";
    const clientLogger = createLogger({ logDir, name: "client" });
    await expect(
      chat(
        { url: gateway.baseUrl, message: SECRET_PROMPT, sessionId },
        clientLogger,
      ),
    ).resolves.toBe(SECRET_PROMPT);

    await stopNodes();
    await clientLogger.flush();

    expect((await readdir(logDir)).sort()).toEqual([
      "client.md",
      "node-gateway.md",
      "node-worker.md",
    ]);

    const gatewayLog = await readLogFile(logDir, "node-gateway");
    expect(gatewayLog).toMatch(ISO_HEADING);
    expect(events(gatewayLog)).toEqual(
      expect.arrayContaining([
        "node.started",
        "request.admitted",
        "peer.forward",
        "checkpoint.cached",
        "node.stopped",
      ]),
    );

    const workerLog = await readLogFile(logDir, "node-worker");
    expect(events(workerLog)).toEqual(
      expect.arrayContaining(["node.started", "request.admitted", "node.stopped"]),
    );

    const clientLog = await readLogFile(logDir, "client");
    expect(events(clientLog)).toEqual(["client.request"]);
    expect(clientLog).toContain(`- sessionId: ${sessionId}`);

    for (const contents of [gatewayLog, workerLog, clientLog]) {
      expect(contents).not.toContain("zebra-orbit-9f3c");
    }
  });

  it("L2: writes nothing when no log directory is named", { timeout: 20_000 }, async () => {
    const logDir = await tempDir("l2");
    const node = await start({
      port: 0,
      dataDir: await tempDir("quiet"),
      logger: createLogger({ name: "node-quiet" }),
    });

    await expect(
      chat({ url: node.baseUrl, message: SECRET_PROMPT, sessionId: "e2e-logging-off" }),
    ).resolves.toBe(SECRET_PROMPT);
    await stopNodes();

    expect(await readdir(logDir)).toEqual([]);
  });

  it("L3: records a policy denial by error code only", { timeout: 20_000 }, async () => {
    const logDir = await tempDir("l3");
    const publicWorker = await start({ port: 0, dataDir: await tempDir("public") });
    const logger = createLogger({ logDir, name: "node-gateway" });
    const gateway = await start({
      port: 0,
      dataDir: await tempDir("gateway"),
      peers: [{ baseUrl: publicWorker.baseUrl, trustProfile: "public" }],
      logger,
    });

    await expect(
      chat({
        url: gateway.baseUrl,
        message: SECRET_PROMPT,
        sessionId: "e2e-logging-deny",
        private: true,
      }),
    ).rejects.toThrow(/POLICY_DENY/);

    await logger.flush();
    const gatewayLog = await readLogFile(logDir, "node-gateway");
    expect(events(gatewayLog)).toContain("request.denied");
    expect(gatewayLog).toContain("- errorCode: POLICY_DENY");
    expect(gatewayLog).not.toContain("zebra-orbit-9f3c");
  });

  it("L4: records peer.unavailable when every peer is gone", { timeout: 20_000 }, async () => {
    const logDir = await tempDir("l4");
    const worker = await start({ port: 0, dataDir: await tempDir("worker") });
    const logger = createLogger({ logDir, name: "node-gateway" });
    const gateway = await start({
      port: 0,
      dataDir: await tempDir("gateway"),
      peers: [{ baseUrl: worker.baseUrl }],
      logger,
    });
    await kill(worker);

    await expect(
      chat({ url: gateway.baseUrl, message: SECRET_PROMPT, sessionId: "e2e-logging-dead" }),
    ).rejects.toThrow(/EXECUTOR_UNAVAILABLE/);

    await logger.flush();
    const gatewayLog = await readLogFile(logDir, "node-gateway");
    expect(events(gatewayLog)).toContain("peer.unavailable");
    expect(gatewayLog).not.toContain("zebra-orbit-9f3c");
  });

  it(
    "L5: records checkpoint handover and rehydration across a gateway failover",
    { timeout: 20_000 },
    async () => {
      const logDir = await tempDir("l5");
      const n2 = await start({
        port: 0,
        dataDir: await tempDir("n2"),
        logger: createLogger({ logDir, name: "node-n2" }),
      });
      const n3 = await start({ port: 0, dataDir: await tempDir("n3") });
      const n1 = await start({
        port: 0,
        dataDir: await tempDir("n1"),
        peers: [{ baseUrl: n3.baseUrl }, { baseUrl: n2.baseUrl }],
        logger: createLogger({ logDir, name: "node-n1", level: "debug" }),
      });

      const sessionId = "e2e-logging-failover";
      await expect(chat({ url: n1.baseUrl, message: "turn one", sessionId })).resolves.toBe(
        "turn one",
      );
      await kill(n3);
      await expect(chat({ url: n1.baseUrl, message: "turn two", sessionId })).resolves.toBe(
        "turn two",
      );

      const gatewayLog = await readLogFile(logDir, "node-n1");
      expect(events(gatewayLog)).toEqual(
        expect.arrayContaining([
          "peer.skip",
          "checkpoint.handover",
          "peer.forward",
          "checkpoint.cached",
        ]),
      );
      expect(gatewayLog).toContain(`- sessionId: ${sessionId}`);

      expect(events(await readLogFile(logDir, "node-n2"))).toContain(
        "checkpoint.rehydrated",
      );
    },
  );

  it("L6: records client.failover when the client switches nodes", { timeout: 20_000 }, async () => {
    const logDir = await tempDir("l6");
    const stateDir = await tempDir("client-state");
    const n2 = await start({ port: 0, dataDir: await tempDir("n2") });
    const n3 = await start({ port: 0, dataDir: await tempDir("n3") });

    const sessionId = "e2e-logging-client-failover";
    const urls = [n3.baseUrl, n2.baseUrl];
    const logger = createLogger({ logDir, name: "client" });
    await expect(
      chatWithFailover({ urls, message: "turn one", sessionId, stateDir }, logger),
    ).resolves.toBe("turn one");
    await waitForCachedCheckpoint(stateDir, sessionId);
    await kill(n3);
    await expect(
      chatWithFailover({ urls, message: "turn two", sessionId, stateDir }, logger),
    ).resolves.toBe("turn two");

    // File writes are queued; on a loaded machine the read beat the write.
    await logger.flush();
    const clientLog = await readLogFile(logDir, "client");
    expect(events(clientLog)).toContain("client.failover");
    expect(clientLog).toContain(`- to: ${n2.baseUrl}`);
  });

  it(
    "L7: MESH_LOG_DIR alone enables CLI logs and the terminal stays log-free",
    { timeout: 30_000 },
    async () => {
      const logDir = await tempDir("l7");
      const dataDir = await tempDir("cli-node");
      const env = {
        ...process.env,
        MESH_LOG_DIR: logDir,
        MESH_LOG_NAME: "cli-node",
      };

      let nodeProcess: ChildProcessWithoutNullStreams | null = spawn(
        process.execPath,
        [nodeCli, "start", "--port", "0", "--data-dir", dataDir],
        { env },
      );
      let nodeStdout = "";
      const baseUrl = await new Promise<string>((resolve, reject) => {
        nodeProcess?.stdout.on("data", (chunk: Buffer) => {
          nodeStdout += chunk.toString();
          const match = /^listening (\S+)$/m.exec(nodeStdout);
          if (match?.[1] !== undefined) resolve(match[1]);
        });
        nodeProcess?.once("exit", (code) =>
          reject(new Error(`mesh-node exited early with ${code}`)),
        );
      });

      try {
        const client = await new Promise<{ stdout: string; code: number | null }>(
          (resolve) => {
            const child = spawn(
              process.execPath,
              [
                clientCli,
                "chat",
                "--url",
                baseUrl,
                "--message",
                SECRET_PROMPT,
                "--session-id",
                "e2e-logging-cli",
              ],
              { env: { ...env, MESH_LOG_NAME: "cli-client" } },
            );
            let stdout = "";
            child.stdout.on("data", (chunk: Buffer) => {
              stdout += chunk.toString();
            });
            child.once("exit", (code) => resolve({ stdout, code }));
          },
        );

        expect(client.code).toBe(0);
        // The answer belongs on the terminal; the log entries do not.
        expect(client.stdout).toContain(SECRET_PROMPT);
        expect(client.stdout).not.toContain("client.request");
        expect(nodeStdout).not.toContain("node.started");
      } finally {
        const exited = new Promise<void>((resolve) =>
          nodeProcess?.once("exit", () => resolve()),
        );
        nodeProcess.kill("SIGINT");
        await exited;
        nodeProcess = null;
      }

      expect((await readdir(logDir)).sort()).toEqual(["cli-client.md", "cli-node.md"]);
      const nodeLog = await readLogFile(logDir, "cli-node");
      expect(events(nodeLog)).toEqual(
        expect.arrayContaining(["node.started", "request.admitted", "node.stopped"]),
      );
      expect(nodeLog).not.toContain("zebra-orbit-9f3c");
      expect(await readLogFile(logDir, "cli-client")).not.toContain("zebra-orbit-9f3c");
    },
  );
});

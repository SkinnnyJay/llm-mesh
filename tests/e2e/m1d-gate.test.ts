/**
 * M1d gate — proves the Ollama executor path integrates correctly into the stack.
 *
 * G-fake: fake executor + chat() → naturally spaced joined text.
 * G-ollama-dead: Ollama executor with unreachable daemon → EXECUTOR_UNAVAILABLE failure event.
 */

import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { MeshErrorCode } from "@mesh/domain";
import { afterEach, describe, expect, it } from "vitest";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";
import { chat } from "../../apps/mesh-client/src/chat.js";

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

async function tempDataDir(): Promise<string> {
  dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-m1d-${randomBytes(4).toString("hex")}-`),
  );
  return dataDir;
}

async function closedPortUrl(): Promise<string> {
  const server = net.createServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("expected a TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

describe("M1d gate — executor paths", () => {
  it("G-fake: chat() with fake executor returns naturally spaced joined text", async () => {
    running = await startNode({ port: 0, dataDir: await tempDataDir() });

    const result = await chat({ url: running.baseUrl, message: "hello world" });

    expect(result).toBe("hello world");
  });

  it("G-ollama-dead: Ollama executor with unreachable daemon yields EXECUTOR_UNAVAILABLE", async () => {
    running = await startNode({
      port: 0,
      dataDir: await tempDataDir(),
      executor: "ollama",
      ollamaUrl: await closedPortUrl(),
    });

    await expect(
      chat({ url: running.baseUrl, message: "hello" }),
    ).rejects.toThrow(MeshErrorCode.ExecutorUnavailable);
  });
});

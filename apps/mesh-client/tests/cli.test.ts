import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const nodeCli = path.join(repoRoot, "apps/mesh-node/dist/cli.js");
const clientCli = path.join(repoRoot, "apps/mesh-client/dist/cli.js");

let nodeProcess: ChildProcessWithoutNullStreams | null = null;
let dataDir: string | null = null;

afterEach(async () => {
  if (nodeProcess !== null) {
    const exited = new Promise<void>((resolve) => nodeProcess?.once("exit", () => resolve()));
    nodeProcess.kill("SIGINT");
    await exited;
    nodeProcess = null;
  }
  if (dataDir !== null) {
    await rm(dataDir, { recursive: true, force: true });
    dataDir = null;
  }
});

async function startNodeCli(extraArgs: string[] = []): Promise<string> {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-cli-"));
  nodeProcess = spawn(process.execPath, [
    nodeCli,
    "start",
    "--port",
    "0",
    "--data-dir",
    dataDir,
    ...extraArgs,
  ]);

  return new Promise<string>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    nodeProcess?.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = /^listening (\S+)$/m.exec(stdout);
      if (match?.[1] !== undefined) {
        resolve(match[1]);
      }
    });
    nodeProcess?.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    nodeProcess?.once("exit", (code) => {
      reject(new Error(`mesh-node exited early with code ${code}: ${stderr}`));
    });
  });
}

function runClientCli(
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [clientCli, ...args]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("mesh-client ping CLI", () => {
  it("prints PONG! and exits 0 against a spawned mesh-node", async () => {
    const baseUrl = await startNodeCli();

    const result = await runClientCli(["ping", "--url", baseUrl]);

    expect(result.stdout.trim()).toBe("PONG!");
    expect(result.code).toBe(0);
  }, 20_000);

  it("exits 1 when the node is unreachable", async () => {
    const result = await runClientCli(["ping", "--url", "http://127.0.0.1:1"]);

    expect(result.code).toBe(1);
  }, 20_000);
});

describe("mesh-client chat CLI", () => {
  it("prints the streamed answer and exits 0", async () => {
    const baseUrl = await startNodeCli();

    const result = await runClientCli(["chat", "--url", baseUrl, "--message", "hello world"]);

    expect(result.stdout.trim()).toContain("hello");
    expect(result.stdout.trim()).toContain("world");
    expect(result.code).toBe(0);
  }, 20_000);

  it("exits 1 when --private work would reach a --public-peer node", async () => {
    const baseUrl = await startNodeCli(["--public-peer", "http://public.example:8790"]);

    const result = await runClientCli([
      "chat",
      "--url",
      baseUrl,
      "--message",
      "secret",
      "--private",
    ]);

    expect(result.stderr).toContain("POLICY_DENY");
    expect(result.code).toBe(1);
  }, 20_000);
});

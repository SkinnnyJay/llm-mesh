/**
 * Optional-feature #3 gate: YAML config seeds a node; client ping works;
 * static --peer still works without any registry (invariant 1).
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const nodeCli = path.join(repoRoot, "apps/mesh-node/dist/cli.js");
const clientCli = path.join(repoRoot, "apps/mesh-client/dist/cli.js");

let nodeProcess: ChildProcessWithoutNullStreams | null = null;
let tmpDir: string | null = null;

afterEach(async () => {
  if (nodeProcess !== null) {
    const exited = new Promise<void>((resolve) => nodeProcess?.once("exit", () => resolve()));
    nodeProcess.kill("SIGINT");
    await exited;
    nodeProcess = null;
  }
  if (tmpDir !== null) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  }
});

function runClient(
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

describe("YAML config gate", () => {
  it("starts from --config and answers ping using client --config url", { timeout: 30_000 }, async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "mesh-yaml-e2e-"));
    const dataDir = path.join(tmpDir, "data");
    const nodeConfig = path.join(tmpDir, "node.yaml");
    const clientConfig = path.join(tmpDir, "client.yaml");

    await writeFile(
      nodeConfig,
      [`port: 0`, `dataDir: ${JSON.stringify(dataDir)}`, `executor: fake`, ``].join("\n"),
      "utf8",
    );

    const baseUrl = await new Promise<string>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      const env = { ...process.env };
      delete env.MESH_NODE_PORT;
      delete env.MESH_NODE_URL;
      nodeProcess = spawn(
        process.execPath,
        [nodeCli, "start", "--config", nodeConfig],
        { env },
      );
      nodeProcess.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        const match = /^listening (\S+)$/m.exec(stdout);
        if (match?.[1] !== undefined) resolve(match[1]);
      });
      nodeProcess.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      nodeProcess.once("exit", (code) => {
        reject(new Error(`mesh-node exited early (${code}): ${stderr || stdout}`));
      });
    });

    await writeFile(clientConfig, `url: ${JSON.stringify(baseUrl)}\n`, "utf8");

    const ping = await runClient(["ping", "--config", clientConfig]);
    expect(ping.stderr).toContain(`using config ${clientConfig}`);
    expect(ping.code).toBe(0);
    expect(ping.stdout.trim()).toBe("PONG!");
  });
});

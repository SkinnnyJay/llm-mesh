import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const nodeCli = path.join(repoRoot, "apps/mesh-node/dist/cli.js");

beforeAll(async () => {
  const { access } = await import("node:fs/promises");
  try {
    await access(nodeCli);
  } catch {
    throw new Error(
      `mesh-node dist missing at ${nodeCli}; run npm run build -w mesh-node before cli-config tests`,
    );
  }
});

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

function childEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function startWithArgs(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
): Promise<{ baseUrl: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    nodeProcess = spawn(process.execPath, [nodeCli, "start", ...args], {
      env: childEnv(envOverrides),
    });
    nodeProcess.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = /^listening (\S+)$/m.exec(stdout);
      if (match?.[1] !== undefined) {
        resolve({ baseUrl: match[1], stdout });
      }
    });
    nodeProcess.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    nodeProcess.once("exit", (code) => {
      reject(new Error(`mesh-node exited early with code ${code}: ${stderr || stdout}`));
    });
  });
}

describe("mesh-node --config", () => {
  it("applies YAML port when MESH_NODE_PORT is unset", { timeout: 20_000 }, async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "mesh-cfg-cli-"));
    const configPath = path.join(tmpDir, "node.yaml");
    const dataDir = path.join(tmpDir, "data");
    await writeFile(
      configPath,
      `port: 0\ndataDir: ${JSON.stringify(dataDir)}\n`,
      "utf8",
    );

    const { baseUrl, stdout } = await startWithArgs(["--config", configPath], {
      MESH_NODE_PORT: undefined,
    });
    // Clear inherited MESH_NODE_PORT from the parent test env if present.
    expect(stdout).toContain(`using config ${configPath}`);
    expect(baseUrl.startsWith("http://127.0.0.1:")).toBe(true);
  });

  it("lets MESH_NODE_PORT beat YAML when present", { timeout: 20_000 }, async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "mesh-cfg-cli-"));
    const configPath = path.join(tmpDir, "node.yaml");
    const dataDir = path.join(tmpDir, "data");
    await writeFile(
      configPath,
      `port: 1\ndataDir: ${JSON.stringify(dataDir)}\n`,
      "utf8",
    );

    const { baseUrl } = await startWithArgs(["--config", configPath, "--host", "127.0.0.1"], {
      MESH_NODE_PORT: "0",
    });
    expect(baseUrl.startsWith("http://127.0.0.1:")).toBe(true);
    // Port 1 would fail to bind for non-root; reaching listen proves env/cli path used 0.
  });

  it("lets --port beat YAML and env", { timeout: 20_000 }, async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "mesh-cfg-cli-"));
    const configPath = path.join(tmpDir, "node.yaml");
    const dataDir = path.join(tmpDir, "data");
    await writeFile(
      configPath,
      `port: 1\ndataDir: ${JSON.stringify(dataDir)}\n`,
      "utf8",
    );

    const { baseUrl } = await startWithArgs(
      ["--config", configPath, "--port", "0"],
      { MESH_NODE_PORT: "1" },
    );
    expect(baseUrl.startsWith("http://127.0.0.1:")).toBe(true);
  });

  it("refuses checkpointToken in the config file", { timeout: 20_000 }, async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "mesh-cfg-cli-"));
    const configPath = path.join(tmpDir, "bad.yaml");
    await writeFile(configPath, "checkpointToken: s3cret\nport: 0\n", "utf8");

    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [
        nodeCli,
        "start",
        "--config",
        configPath,
        "--data-dir",
        path.join(tmpDir!, "data"),
      ]);
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.once("exit", (code) => resolve({ code, stderr }));
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/checkpointToken cannot be set from config/);
  });
});

describe("mesh-node --help secrecy", () => {
  function helpOutput(
    args: string[],
    envOverrides: Record<string, string | undefined>,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      const child = spawn(process.execPath, [nodeCli, ...args, "--help"], {
        env: childEnv(envOverrides),
      });
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.once("error", reject);
      child.once("exit", () => resolve(stdout + stderr));
    });
  }

  it("never prints MESH_CHECKPOINT_TOKEN in start --help", { timeout: 20_000 }, async () => {
    const secret = "s3cr3t-checkpoint-token-do-not-print";
    const out = await helpOutput(["start"], { MESH_CHECKPOINT_TOKEN: secret });

    expect(out).toContain("--checkpoint-token");
    expect(out).not.toContain(secret);
  });
});

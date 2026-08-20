import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Server } from "node:http";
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
let streamingServer: Server | null = null;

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
  if (streamingServer !== null) {
    await new Promise<void>((resolve) => streamingServer?.close(() => resolve()));
    streamingServer = null;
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
  }, 30_000);

  it("--json prints JSON with ok, text, rttMs >= 0, and nodeId", async () => {
    const baseUrl = await startNodeCli();

    const result = await runClientCli(["ping", "--url", baseUrl, "--json"]);

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    expect(parsed.ok).toBe(true);
    expect(parsed.text).toBe("PONG!");
    expect(typeof parsed.rttMs).toBe("number");
    expect(parsed.rttMs as number).toBeGreaterThanOrEqual(0);
    expect(typeof parsed.nodeId).toBe("string");
  }, 30_000);

  it("exits 1 when the node is unreachable", async () => {
    const result = await runClientCli(["ping", "--url", "http://127.0.0.1:1"]);

    expect(result.code).toBe(1);
  }, 30_000);
});

describe("mesh-client chat CLI", () => {
  it("writes each token before the SSE response completes", async () => {
    let releaseCompletion: (() => void) | undefined;
    const completionReleased = new Promise<void>((resolve) => {
      releaseCompletion = resolve;
    });
    let markFirstTokenSent: (() => void) | undefined;
    const firstTokenSent = new Promise<void>((resolve) => {
      markFirstTokenSent = resolve;
    });
    streamingServer = createServer((request, response) => {
      if (request.url === "/v1/capabilities") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            protocol: "mesh/1",
            nodeId: "node_streaming_test",
            executors: ["fake"],
            trustProfile: "owned",
          }),
        );
        return;
      }
      if (request.method === "POST" && request.url === "/v1/execute") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", async () => {
          const requestId = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            requestId: string;
          }).requestId;
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.flushHeaders();
          response.write(
            `data: ${JSON.stringify({ type: "token", requestId, sequence: 1, text: "first-" })}\n\n`,
          );
          markFirstTokenSent?.();
          await completionReleased;
          response.write(
            `data: ${JSON.stringify({ type: "token", requestId, sequence: 2, text: "second" })}\n\n`,
          );
          response.end(
            `data: ${JSON.stringify({ type: "completed", requestId, sequence: 3 })}\n\n`,
          );
        });
        return;
      }
      response.writeHead(404).end();
    });
    const baseUrl = await new Promise<string>((resolve) =>
      streamingServer?.listen(0, "127.0.0.1", () => {
        const address = streamingServer?.address() as { port: number };
        resolve(`http://127.0.0.1:${address.port}`);
      }),
    );

    const child = spawn(process.execPath, [
      clientCli,
      "chat",
      "--url",
      baseUrl,
      "--message",
      "stream now",
    ]);
    let stdout = "";
    const firstTokenWritten = new Promise<void>((resolve) => {
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.includes("first-")) resolve();
      });
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await firstTokenSent;
      await expect(
        Promise.race([
          firstTokenWritten,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("first token was buffered until stream completion")),
              1_000,
            );
          }),
        ]),
      ).resolves.toBeUndefined();
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      releaseCompletion?.();
    }
    await expect(exited).resolves.toBe(0);
    expect(stdout).toContain("first-second");
  }, 30_000);

  it("prints the streamed answer and exits 0", async () => {
    const baseUrl = await startNodeCli();

    const result = await runClientCli(["chat", "--url", baseUrl, "--message", "hello world"]);

    expect(result.stdout.trim()).toContain("hello");
    expect(result.stdout.trim()).toContain("world");
    expect(result.code).toBe(0);
  }, 30_000);

  it("prints sessionId to stderr when --session-id is omitted", async () => {
    const baseUrl = await startNodeCli();

    const result = await runClientCli(["chat", "--url", baseUrl, "--message", "hello"]);

    expect(result.stderr).toMatch(/^sessionId=session_[0-9a-f-]+/m);
    expect(result.code).toBe(0);
  }, 30_000);

  it("does not print sessionId to stderr when --session-id is supplied", async () => {
    const baseUrl = await startNodeCli();

    const result = await runClientCli([
      "chat",
      "--url",
      baseUrl,
      "--message",
      "hello",
      "--session-id",
      "session_explicit",
    ]);

    expect(result.stderr).not.toContain("sessionId=");
    expect(result.code).toBe(0);
  }, 30_000);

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
  }, 30_000);
});

describe("mesh-client checkpoint CLI", () => {
  it("checkpoint get writes JSON to stdout", async () => {
    const baseUrl = await startNodeCli();
    const sessionId = "session_cli_get_test";
    await runClientCli([
      "chat",
      "--url",
      baseUrl,
      "--message",
      "hello",
      "--session-id",
      sessionId,
    ]);

    const result = await runClientCli([
      "checkpoint",
      "get",
      "--url",
      baseUrl,
      "--session-id",
      sessionId,
    ]);

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { sessionId: string; protocol: string };
    expect(parsed.sessionId).toBe(sessionId);
    expect(parsed.protocol).toBe("mesh/1");
  }, 30_000);

  it("checkpoint get --out writes JSON to file", async () => {
    const baseUrl = await startNodeCli();
    const sessionId = "session_cli_out_test";
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mesh-cpget-"));
    const outFile = path.join(tmpDir, "checkpoint.json");
    try {
      await runClientCli([
        "chat",
        "--url",
        baseUrl,
        "--message",
        "hello",
        "--session-id",
        sessionId,
      ]);

      const result = await runClientCli([
        "checkpoint",
        "get",
        "--url",
        baseUrl,
        "--session-id",
        sessionId,
        "--out",
        outFile,
      ]);

      expect(result.code).toBe(0);
      expect(result.stderr).toContain(outFile);
      const { readFile } = await import("node:fs/promises");
      const raw = await readFile(outFile, "utf8");
      const parsed = JSON.parse(raw) as { sessionId: string };
      expect(parsed.sessionId).toBe(sessionId);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("checkpoint get exits 1 when session is missing", async () => {
    const baseUrl = await startNodeCli();

    const result = await runClientCli([
      "checkpoint",
      "get",
      "--url",
      baseUrl,
      "--session-id",
      "session_nonexistent",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no checkpoint found");
  }, 30_000);

  it("checkpoint rehydrate posts a checkpoint file to the node", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "mesh-cprehy-src-"));
    const targetDir = await mkdtemp(path.join(os.tmpdir(), "mesh-cprehy-tgt-"));
    const cpFile = path.join(sourceDir, "checkpoint.json");
    // Use a second nodeProcess for the target node
    let targetProcess: ChildProcessWithoutNullStreams | null = null;
    try {
      const sessionId = "session_rehydrate_cli";

      // Chat on the source node (already started in afterEach's nodeProcess)
      const sourceUrl = await startNodeCli();
      await runClientCli([
        "chat",
        "--url",
        sourceUrl,
        "--message",
        "hello",
        "--session-id",
        sessionId,
      ]);

      // Save checkpoint to file
      await runClientCli([
        "checkpoint",
        "get",
        "--url",
        sourceUrl,
        "--session-id",
        sessionId,
        "--out",
        cpFile,
      ]);

      // Start a fresh target node
      targetProcess = spawn(process.execPath, [
        nodeCli,
        "start",
        "--port",
        "0",
        "--data-dir",
        targetDir,
      ]);
      const targetUrl = await new Promise<string>((resolve, reject) => {
        let stdout = "";
        targetProcess?.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
          const m = /^listening (\S+)$/m.exec(stdout);
          if (m?.[1]) resolve(m[1]);
        });
        targetProcess?.once("exit", (code) =>
          reject(new Error(`target node exited with ${code}`)),
        );
      });

      const result = await runClientCli([
        "checkpoint",
        "rehydrate",
        "--url",
        targetUrl,
        "--file",
        cpFile,
      ]);

      expect(result.code).toBe(0);
      expect(result.stderr).toContain("rehydrated session");

      // Verify the session is available on the target
      const getResult = await runClientCli([
        "checkpoint",
        "get",
        "--url",
        targetUrl,
        "--session-id",
        sessionId,
      ]);
      expect(getResult.code).toBe(0);
      const parsed = JSON.parse(getResult.stdout) as { sessionId: string };
      expect(parsed.sessionId).toBe(sessionId);
    } finally {
      if (targetProcess !== null) {
        const exited = new Promise<void>((resolve) => targetProcess?.once("exit", () => resolve()));
        targetProcess.kill("SIGINT");
        await exited;
      }
      await rm(sourceDir, { recursive: true, force: true });
      await rm(targetDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("mesh-client failover CLI", () => {
  it("migrates a session and continues chat on the replacement node", async () => {
    const nodeADir = await mkdtemp(path.join(os.tmpdir(), "mesh-fo-a-"));
    let nodeAProcess: ChildProcessWithoutNullStreams | null = null;
    try {
      // Start node B (source) — this uses afterEach's nodeProcess
      const nodeBUrl = await startNodeCli();
      const sessionId = "session_failover_cli";
      await runClientCli([
        "chat",
        "--url",
        nodeBUrl,
        "--message",
        "hello world",
        "--session-id",
        sessionId,
      ]);

      // Start node A (replacement)
      nodeAProcess = spawn(process.execPath, [
        nodeCli,
        "start",
        "--port",
        "0",
        "--data-dir",
        nodeADir,
      ]);
      const nodeAUrl = await new Promise<string>((resolve, reject) => {
        let stdout = "";
        nodeAProcess?.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
          const m = /^listening (\S+)$/m.exec(stdout);
          if (m?.[1]) resolve(m[1]);
        });
        nodeAProcess?.once("exit", (code) =>
          reject(new Error(`node A exited with ${code}`)),
        );
      });

      // Run failover: fetch from B, rehydrate onto A, continue chat
      const result = await runClientCli([
        "failover",
        "--from",
        nodeBUrl,
        "--to",
        nodeAUrl,
        "--session-id",
        sessionId,
        "--message",
        "next turn",
      ]);

      expect(result.code).toBe(0);
      expect(result.stderr).toContain("rehydrated session");
      expect(result.stdout.trim()).toBeTruthy();
    } finally {
      if (nodeAProcess !== null) {
        const exited = new Promise<void>((resolve) => nodeAProcess?.once("exit", () => resolve()));
        nodeAProcess.kill("SIGINT");
        await exited;
      }
      await rm(nodeADir, { recursive: true, force: true });
    }
  }, 30_000);

  it("uses --checkpoint file when --from is omitted", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mesh-fo-cp-"));
    const cpFile = path.join(tmpDir, "cp.json");
    let nodeAProcess: ChildProcessWithoutNullStreams | null = null;
    const nodeADir = await mkdtemp(path.join(os.tmpdir(), "mesh-fo-a2-"));
    try {
      // Start node B, chat, save checkpoint, kill B
      const nodeBUrl = await startNodeCli();
      const sessionId = "session_failover_file_cli";
      await runClientCli([
        "chat",
        "--url",
        nodeBUrl,
        "--message",
        "hello world",
        "--session-id",
        sessionId,
      ]);
      await runClientCli([
        "checkpoint",
        "get",
        "--url",
        nodeBUrl,
        "--session-id",
        sessionId,
        "--out",
        cpFile,
      ]);

      // Kill node B
      if (nodeProcess !== null) {
        const exited = new Promise<void>((resolve) => nodeProcess?.once("exit", () => resolve()));
        nodeProcess.kill("SIGINT");
        await exited;
        nodeProcess = null;
      }

      // Start node A (replacement)
      nodeAProcess = spawn(process.execPath, [
        nodeCli,
        "start",
        "--port",
        "0",
        "--data-dir",
        nodeADir,
      ]);
      const nodeAUrl = await new Promise<string>((resolve, reject) => {
        let stdout = "";
        nodeAProcess?.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
          const m = /^listening (\S+)$/m.exec(stdout);
          if (m?.[1]) resolve(m[1]);
        });
        nodeAProcess?.once("exit", (code) =>
          reject(new Error(`node A exited with ${code}`)),
        );
      });

      const result = await runClientCli([
        "failover",
        "--checkpoint",
        cpFile,
        "--to",
        nodeAUrl,
        "--session-id",
        sessionId,
        "--message",
        "continued after kill",
      ]);

      expect(result.code).toBe(0);
      expect(result.stderr).toContain("rehydrated session");
      expect(result.stdout.trim()).toBeTruthy();
    } finally {
      if (nodeAProcess !== null) {
        const exited = new Promise<void>((resolve) => nodeAProcess?.once("exit", () => resolve()));
        nodeAProcess.kill("SIGINT");
        await exited;
      }
      await rm(tmpDir, { recursive: true, force: true });
      await rm(nodeADir, { recursive: true, force: true });
    }
  }, 30_000);

  // Failing over must not renegotiate the policy the session was running under,
  // so the continued turn has to be able to stay private.
  it("keeps the turn private when --private is passed", async () => {
    const gatewayDir = await mkdtemp(path.join(os.tmpdir(), "mesh-fo-priv-"));
    let gatewayProcess: ChildProcessWithoutNullStreams | null = null;
    try {
      const workerUrl = await startNodeCli();
      const sessionId = "session_failover_private_cli";
      await runClientCli([
        "chat",
        "--url",
        workerUrl,
        "--message",
        "hello world",
        "--session-id",
        sessionId,
      ]);

      // The gateway's only peer is public, so private work must be denied.
      gatewayProcess = spawn(process.execPath, [
        nodeCli,
        "start",
        "--port",
        "0",
        "--data-dir",
        gatewayDir,
        "--public-peer",
        workerUrl,
      ]);
      const gatewayUrl = await new Promise<string>((resolve, reject) => {
        let stdout = "";
        gatewayProcess?.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
          const m = /^listening (\S+)$/m.exec(stdout);
          if (m?.[1]) resolve(m[1]);
        });
        gatewayProcess?.once("exit", (code) =>
          reject(new Error(`gateway exited with ${code}`)),
        );
      });

      const result = await runClientCli([
        "failover",
        "--from",
        workerUrl,
        "--to",
        gatewayUrl,
        "--session-id",
        sessionId,
        "--message",
        "the launch codes",
        "--private",
      ]);

      expect(result.stderr).toContain("POLICY_DENY");
      expect(result.code).toBe(1);
    } finally {
      if (gatewayProcess !== null) {
        const exited = new Promise<void>((resolve) =>
          gatewayProcess?.once("exit", () => resolve()),
        );
        gatewayProcess.kill("SIGINT");
        await exited;
      }
      await rm(gatewayDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("exits 1 when neither --from nor --checkpoint is provided", async () => {
    const result = await runClientCli([
      "failover",
      "--to",
      "http://127.0.0.1:1",
      "--session-id",
      "session_x",
      "--message",
      "hi",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--from or --checkpoint");
  }, 10_000);
});

describe("mesh-client chat --fallback-url CLI (auto-failover)", () => {
  it("continues session on fallback node when primary dies between turns", async () => {
    const nodeADir = await mkdtemp(path.join(os.tmpdir(), "mesh-af-cli-a-"));
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "mesh-af-cli-state-"));
    let nodeAProcess: ChildProcessWithoutNullStreams | null = null;
    try {
      // Start node B (primary) and chat once to build a checkpoint in stateDir.
      const nodeBUrl = await startNodeCli();
      const sessionId = "session_af_cli";

      const firstResult = await runClientCli([
        "chat",
        "--url", nodeBUrl,
        "--message", "hello world",
        "--session-id", sessionId,
        "--state-dir", stateDir,
        "--fallback-url", "http://127.0.0.1:1", // placeholder — not needed yet
      ]);
      expect(firstResult.code).toBe(0);
      expect(firstResult.stdout.trim()).toBeTruthy();

      // Wait for async checkpoint write then kill node B.
      await new Promise((r) => setTimeout(r, 300));
      if (nodeProcess !== null) {
        const exited = new Promise<void>((resolve) => nodeProcess?.once("exit", () => resolve()));
        nodeProcess.kill("SIGINT");
        await exited;
        nodeProcess = null;
      }

      // Start fresh node A as the fallback.
      nodeAProcess = spawn(process.execPath, [nodeCli, "start", "--port", "0", "--data-dir", nodeADir]);
      const nodeAUrl = await new Promise<string>((resolve, reject) => {
        let stdout = "";
        nodeAProcess?.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
          const m = /^listening (\S+)$/m.exec(stdout);
          if (m?.[1]) resolve(m[1]);
        });
        nodeAProcess?.once("exit", (code) => reject(new Error(`node A exited with ${code}`)));
      });

      // Second turn: primary B is dead, fallback A has the checkpoint from stateDir.
      const secondResult = await runClientCli([
        "chat",
        "--url", nodeBUrl,
        "--message", "next turn",
        "--session-id", sessionId,
        "--state-dir", stateDir,
        "--fallback-url", nodeAUrl,
      ]);

      expect(secondResult.code).toBe(0);
      expect(secondResult.stdout.trim()).toBeTruthy();
    } finally {
      if (nodeAProcess !== null) {
        const exited = new Promise<void>((resolve) => nodeAProcess?.once("exit", () => resolve()));
        nodeAProcess.kill("SIGINT");
        await exited;
      }
      await rm(nodeADir, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("mesh-client --help secrecy", () => {
  function helpWithEnv(
    args: string[],
    envOverrides: Record<string, string>,
  ): Promise<string> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [clientCli, ...args, "--help"], {
        env: { ...process.env, ...envOverrides },
      });
      let out = "";
      child.stdout.on("data", (c: Buffer) => {
        out += c.toString();
      });
      child.stderr.on("data", (c: Buffer) => {
        out += c.toString();
      });
      child.once("exit", () => resolve(out));
    });
  }

  const secret = "s3cr3t-checkpoint-token-do-not-print";

  it.each([["chat"], ["checkpoint", "get"], ["failover"]])(
    "never prints MESH_CHECKPOINT_TOKEN in %s --help",
    async (...command: string[]) => {
      const out = await helpWithEnv(command, { MESH_CHECKPOINT_TOKEN: secret });

      expect(out).toContain("--checkpoint-token");
      expect(out).not.toContain(secret);
    },
  );
});

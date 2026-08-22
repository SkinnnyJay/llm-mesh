import { spawn } from "node:child_process";
import { ed25519 } from "@noble/curves/ed25519.js";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const nodeCli = path.join(repoRoot, "apps/mesh-node/dist/cli.js");
const clientCli = path.join(repoRoot, "apps/mesh-client/dist/cli.js");

let streamingServer: Server | null = null;

/**
 * Teardown runs from afterEach, which vitest still executes when a test times
 * out — unlike a test-body `finally`, which an abandoned body never reaches.
 * Resources register here BEFORE anything that can block, so a node that is
 * slow to print "listening" cannot be leaked.
 */
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  if (streamingServer !== null) {
    await new Promise<void>((resolve) => streamingServer?.close(() => resolve()));
    streamingServer = null;
  }
});

interface SpawnedNode {
  url: string;
  /** Idempotent: safe from a test body and again during teardown. */
  stop(): Promise<void>;
}

const LISTENING_TIMEOUT_MS = 20_000;

/**
 * Every test here spawns a real mesh-node and waits up to LISTENING_TIMEOUT_MS
 * for it to bind. The enclosing test budget has to exceed that or the helper's
 * own timeout is unreachable — vitest's 5s default killed the test first, which
 * showed up as an occasional whole-file failure under a loaded parallel suite
 * rather than as the "never printed listening" message the helper would give.
 *
 * `cli-config.test.ts`, the other file that spawns nodes, sets 20s per test for
 * the same reason.
 */
vi.setConfig({ testTimeout: LISTENING_TIMEOUT_MS + 15_000 });

async function spawnNode(
  extraArgs: string[] = [],
  options: { dataDir?: string; label?: string } = {},
): Promise<SpawnedNode> {
  const owned = options.dataDir === undefined;
  const dir = options.dataDir ?? (await mkdtemp(path.join(os.tmpdir(), "mesh-cli-")));
  const label = options.label ?? "mesh-node";
  const child = spawn(process.execPath, [
    nodeCli,
    "start",
    "--port",
    "0",
    "--data-dir",
    dir,
    ...extraArgs,
  ]);

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGINT");
      await exited;
    }
  };

  // Registered before the await below, so a hang cannot strand the process.
  cleanups.push(async () => {
    await stop();
    if (owned) await rm(dir, { recursive: true, force: true });
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `${label} never printed "listening" within ${LISTENING_TIMEOUT_MS}ms; stderr: ${stderr || "(empty)"}`,
        ),
      );
    }, LISTENING_TIMEOUT_MS);
    timer.unref?.();

    const check = (): void => {
      const match = /^listening (\S+)$/m.exec(stdout);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    child.stdout.on("data", check);
    check();
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${label} exited early with code ${code}: ${stderr}`));
    });
  });

  return { url, stop };
}

async function startNodeCli(extraArgs: string[] = []): Promise<string> {
  return (await spawnNode(extraArgs)).url;
}

/** Derives the Ed25519 public key the client will sign with from its seed. */
function subjectPublicKeyFrom(seedHex: string): string {
  return Buffer.from(ed25519.getPublicKey(Buffer.from(seedHex, "hex"))).toString("hex");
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
      const target = await spawnNode([], { dataDir: targetDir, label: "target node" });
      const targetUrl = target.url;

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
      await rm(sourceDir, { recursive: true, force: true });
      await rm(targetDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("mesh-client failover CLI", () => {
  it("migrates a session and continues chat on the replacement node", async () => {
    const nodeADir = await mkdtemp(path.join(os.tmpdir(), "mesh-fo-a-"));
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
      const nodeA = await spawnNode([], { dataDir: nodeADir, label: "node A" });
      const nodeAUrl = nodeA.url;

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
      await rm(nodeADir, { recursive: true, force: true });
    }
  }, 30_000);

  it("uses --checkpoint file when --from is omitted", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mesh-fo-cp-"));
    const cpFile = path.join(tmpDir, "cp.json");
    const nodeADir = await mkdtemp(path.join(os.tmpdir(), "mesh-fo-a2-"));
    try {
      // Start node B, chat, save checkpoint, kill B
      const nodeB = await spawnNode();
      const nodeBUrl = nodeB.url;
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
      await nodeB.stop();

      // Start node A (replacement)
      const nodeA = await spawnNode([], { dataDir: nodeADir, label: "node A" });
      const nodeAUrl = nodeA.url;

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
      await rm(tmpDir, { recursive: true, force: true });
      await rm(nodeADir, { recursive: true, force: true });
    }
  }, 30_000);

  // Failing over must not renegotiate the policy the session was running under,
  // so the continued turn has to be able to stay private.
  it("keeps the turn private when --private is passed", async () => {
    const gatewayDir = await mkdtemp(path.join(os.tmpdir(), "mesh-fo-priv-"));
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
      const gateway = await spawnNode(["--public-peer", workerUrl], { dataDir: gatewayDir, label: "gateway" });
      const gatewayUrl = gateway.url;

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
    try {
      // Start node B (primary) and chat once to build a checkpoint in stateDir.
      const nodeB = await spawnNode();
      const nodeBUrl = nodeB.url;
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

      await nodeB.stop();

      // Start fresh node A as the fallback.
      const nodeA = await spawnNode([], { dataDir: nodeADir, label: "node A" });
      const nodeAUrl = nodeA.url;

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

describe("mesh-client attest identity pin", () => {
  it("honours MESH_EXPECT_NODE_ID from the environment", async () => {
    const node = await spawnNode();

    const result = await new Promise<{ code: number | null; stderr: string }>(
      (resolve) => {
        const child = spawn(
          process.execPath,
          [clientCli, "attest", "--url", node.url, "--advisory"],
          { env: { ...process.env, MESH_EXPECT_NODE_ID: "node_definitely_not_this" } },
        );
        let stderr = "";
        child.stderr.on("data", (c: Buffer) => {
          stderr += c.toString();
        });
        child.once("exit", (code) => resolve({ code, stderr }));
      },
    );

    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/node/i);
  });
});

describe("mesh-client --url resolution", () => {
  it("accepts a url from the environment with no --url flag", async () => {
    const node = await spawnNode();

    const result = await new Promise<{ code: number | null; stdout: string }>(
      (resolve) => {
        const child = spawn(process.execPath, [clientCli, "ping"], {
          env: { ...process.env, MESH_NODE_URL: node.url },
        });
        let stdout = "";
        child.stdout.on("data", (c: Buffer) => {
          stdout += c.toString();
        });
        child.once("exit", (code) => resolve({ code, stdout }));
      },
    );

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("PONG!");
  });

  it("exits non-zero when no layer supplies a url", async () => {
    const result = await new Promise<{ code: number | null; stderr: string }>(
      (resolve) => {
        const child = spawn(process.execPath, [clientCli, "ping"], {
          env: { ...process.env, MESH_NODE_URL: undefined },
        });
        let stderr = "";
        child.stderr.on("data", (c: Buffer) => {
          stderr += c.toString();
        });
        child.once("exit", (code) => resolve({ code, stderr }));
      },
    );

    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/--url/);
  });
});

describe("capability grants through the real binaries", () => {
  /** Runs a `mesh-node` subcommand to completion and returns its stdout. */
  function runNodeCli(args: string[]): Promise<{ code: number | null; stdout: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [nodeCli, ...args]);
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.once("exit", (code) => resolve({ code, stdout }));
    });
  }

  it("denies an ungranted client and serves a granted one", async () => {
    // Drives the flags, not startNode(): the whole feature was once parsed,
    // validated, merged and then dropped before reaching the node, and only a
    // test that goes through the CLI could see it.
    const dir = await mkdtemp(path.join(os.tmpdir(), "mesh-cli-grant-"));
    cleanups.push(async () => {
      await rm(dir, { recursive: true, force: true });
    });
    const rootKey = path.join(dir, "fleet-root.json");
    const root = await runNodeCli(["grant", "root", "--root-key", rootKey]);
    expect(root.code).toBe(0);
    const rootPublicKey = root.stdout.trim();
    expect(rootPublicKey).toMatch(/^[0-9a-f]{64}$/);

    const baseUrl = await startNodeCli(["--grant-root", rootPublicKey]);
    const stateDir = path.join(dir, "client-state");

    const denied = await runClientCli([
      "chat",
      "--url",
      baseUrl,
      "--message",
      "hello",
      "--state-dir",
      stateDir,
    ]);
    expect(denied.code).not.toBe(0);
    expect(denied.stderr).toMatch(/no grant presented/);

    // The client's key exists now, so it can be named as a grant's subject.
    const identity = JSON.parse(
      await readFile(path.join(stateDir, "client-identity.json"), "utf8"),
    ) as { seedHex: string };
    const subject = await runNodeCli([
      "grant",
      "issue",
      "--root-key",
      rootKey,
      "--subject",
      subjectPublicKeyFrom(identity.seedHex),
      "--executors",
      "fake",
    ]);
    expect(subject.code).toBe(0);
    const grantPath = path.join(dir, "worker.grant.json");
    await writeFile(grantPath, subject.stdout, "utf8");

    const granted = await runClientCli([
      "chat",
      "--url",
      baseUrl,
      "--message",
      "hello",
      "--state-dir",
      stateDir,
      "--grant",
      grantPath,
    ]);
    expect(granted.code).toBe(0);
    expect(granted.stdout).toContain("hello");
  });
});

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { chat } from "../../apps/mesh-client/src/index.js";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const INSPECTOR_CLI = path.join(REPO, "apps/mesh-inspector/dist/cli.js");

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const children: Array<ReturnType<typeof spawn>> = [];

afterEach(async () => {
  while (children.length > 0) {
    const child = children.pop()!;
    child.kill("SIGTERM");
  }
  while (running.length > 0) await running.pop()!.stop();
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

describe("mesh-inspector", () => {
  it("serves a read-only page that only proxies public surfaces", { timeout: 30_000 }, async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-inspector-"));
    dataDirs.push(dataDir);
    const node = await startNode({ port: 0, dataDir });
    running.push(node);

    const LEAK = "UNIQUE_PROMPT_SHOULD_NEVER_APPEAR_IN_INSPECTOR";
    await chat({ url: node.baseUrl, message: LEAK, sessionId: "insp_session" });

    const inspectorPort = 18_000 + Math.floor(Math.random() * 1000);
    const child = spawn(
      process.execPath,
      [INSPECTOR_CLI, "--url", node.baseUrl, "--port", String(inspectorPort)],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(child);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("inspector did not start")), 10_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("listening")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`inspector exited early: ${code}`));
      });
    });

    const page = await (await fetch(`http://127.0.0.1:${inspectorPort}/`)).text();
    expect(page).toContain("mesh-inspector");

    // The page's PATHS map and the server's /proxy prefix are separate
    // literals; nothing else checks they still agree. Fetch each panel URL the
    // page would use and require it to reach the node.
    const paths = Array.from(page.matchAll(/"(\/proxy\/[^"]+)"/g), (m) => m[1]!);
    expect(paths.length).toBeGreaterThan(0);
    for (const proxyPath of paths) {
      const proxied = await fetch(`http://127.0.0.1:${inspectorPort}${proxyPath}`);
      expect(proxied.status, `${proxyPath} should be reachable`).toBe(200);
      await proxied.body?.cancel();
    }
    expect(page).not.toContain(LEAK);

    const stats = await (await fetch(`http://127.0.0.1:${inspectorPort}/proxy/v1/stats`)).json();
    expect(stats).toHaveProperty("nodeId");
    expect(JSON.stringify(stats)).not.toContain(LEAK);

    const health = await (await fetch(`http://127.0.0.1:${inspectorPort}/proxy/health`)).text();
    expect(health.toLowerCase()).not.toContain(LEAK.toLowerCase());
  });
});

import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDoctor } from "../src/doctor.js";
import { startNode, type RunningNode } from "../src/start.js";

const dataDirs: string[] = [];
const running: RunningNode[] = [];

async function tempDataDir(): Promise<string> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-doctor-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

async function start(dataDir: string): Promise<RunningNode> {
  const node = await startNode({ port: 0, dataDir });
  running.push(node);
  return node;
}

async function unusedPortUrl(): Promise<string> {
  const server = net.createServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        reject(new Error("expected TCP address"));
        return;
      }
      resolve(addr.port);
    });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()!.stop();
  }
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

describe("runDoctor", () => {
  it("fresh empty data-dir is healthy (no --url): data-dir ok, identity and sqlite warn", async () => {
    const dataDir = await tempDataDir();

    const result = await runDoctor({ dataDir });

    expect(result.ok).toBe(true);
    expect(result.lines).toContain("doctor: healthy");
    expect(result.lines.some((l) => l.startsWith("ok   data-dir"))).toBe(true);
    expect(result.lines.some((l) => l.startsWith("warn identity") && l.includes("missing"))).toBe(
      true,
    );
    expect(result.lines.some((l) => l.startsWith("warn sqlite") && l.includes("missing"))).toBe(
      true,
    );
  });

  it("corrupt identity.json reports unhealthy", async () => {
    const dataDir = await tempDataDir();
    await writeFile(path.join(dataDir, "identity.json"), '{"version":1,"algorithm":"bad"}');

    const result = await runDoctor({ dataDir });

    expect(result.ok).toBe(false);
    expect(result.lines).toContain("doctor: unhealthy");
    expect(result.lines.some((l) => l.startsWith("fail identity"))).toBe(true);
  });

  it("running node passes --url health check and nodeId matches identity", async () => {
    const dataDir = await tempDataDir();
    const node = await start(dataDir);

    const result = await runDoctor({ dataDir, url: node.baseUrl });

    expect(result.ok).toBe(true);
    expect(result.lines).toContain("doctor: healthy");
    expect(result.lines.some((l) => l.startsWith("ok   health") && l.includes("matches identity"))).toBe(true);
  });

  it("unreachable --url reports unhealthy", async () => {
    const dataDir = await tempDataDir();
    const deadUrl = await unusedPortUrl();

    const result = await runDoctor({ dataDir, url: deadUrl });

    expect(result.ok).toBe(false);
    expect(result.lines).toContain("doctor: unhealthy");
    expect(result.lines.some((l) => l.startsWith("fail health"))).toBe(true);
  });
});

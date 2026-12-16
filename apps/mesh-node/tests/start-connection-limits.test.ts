import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";
import { type RunningNode, startNode } from "../src/start.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  while (sockets.length > 0) defined(sockets.pop()).destroy();
  while (running.length > 0) await defined(running.pop()).stop();
  while (dataDirs.length > 0) await rm(defined(dataDirs.pop()), { recursive: true, force: true });
});

async function kept(baseUrl: string): Promise<boolean> {
  const { hostname, port } = new URL(baseUrl);
  const socket = connect(Number(port), hostname);
  sockets.push(socket);
  socket.on("error", () => {});
  socket.resume();
  return new Promise((resolve) => {
    socket.once("close", () => resolve(false));
    socket.once("connect", () => {
      socket.write("GET /health HTTP/1.1\r\nHost: x\r\n");
      setTimeout(() => resolve(!socket.destroyed), 200);
    });
  });
}

async function nodeWith(
  options: Omit<Parameters<typeof startNode>[0], "dataDir"> = {},
): Promise<RunningNode> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-conn-cap-"));
  dataDirs.push(dataDir);
  const node = await startNode({ port: 0, dataDir, ...options });
  running.push(node);
  return node;
}

describe("startNode connection limits", () => {
  it("applies --max-connections-per-address to the HTTP listener", async () => {
    const node = await nodeWith({ maxConnectionsPerAddress: 2 });

    const results = [await kept(node.baseUrl), await kept(node.baseUrl), await kept(node.baseUrl)];

    expect(results).toEqual([true, true, false]);
  });

  it("exempts a --trusted-proxy address from the per-client cap", async () => {
    const node = await nodeWith({ maxConnectionsPerAddress: 1, trustedProxies: ["127.0.0.1"] });

    const results = [await kept(node.baseUrl), await kept(node.baseUrl)];

    expect(results).toEqual([true, true]);
  });

  it("applies --max-connections to the HTTP listener", async () => {
    const node = await nodeWith({ maxConnections: 2 });

    const results = [await kept(node.baseUrl), await kept(node.baseUrl), await kept(node.baseUrl)];

    expect(results).toEqual([true, true, false]);
  });

  it("hands --trusted-proxy to the HTTP listener", async () => {
    await expect(nodeWith({ trustedProxies: ["not-an-address"] })).rejects.toThrow(
      "uncapped address is not an IP address or CIDR range",
    );
  });
});

/**
 * The connection caps are enforced by the HTTP transport. This pins that
 * `startNode` hands them over, since a cap set on the command line and dropped
 * on the way to the transport would look configured and protect nothing.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startNode, type RunningNode } from "../src/start.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  while (sockets.length > 0) sockets.pop()!.destroy();
  while (running.length > 0) await running.pop()!.stop();
  while (dataDirs.length > 0) await rm(dataDirs.pop()!, { recursive: true, force: true });
});

/** Whether the node is still holding a fresh socket a moment after accepting it. */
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

describe("startNode connection limits", () => {
  it("applies --max-connections-per-address to the HTTP listener", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-conn-cap-"));
    dataDirs.push(dataDir);
    const node = await startNode({ port: 0, dataDir, maxConnectionsPerAddress: 2 });
    running.push(node);

    const results = [await kept(node.baseUrl), await kept(node.baseUrl), await kept(node.baseUrl)];

    expect(results).toEqual([true, true, false]);
  });
});

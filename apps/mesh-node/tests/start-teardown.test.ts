import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { defined } from "../../../tests/support/defined.js";

vi.mock("@mesh/discovery-mdns", () => ({
  createMdnsDiscovery: () => ({
    advertise: async () => {},
    close: async () => {
      throw new Error("simulated discovery close failure");
    },
    browse: async function* () {},
  }),
}));

const { startNode } = await import("../src/start.js");

const dataDirs: string[] = [];

afterEach(async () => {
  while (dataDirs.length > 0) {
    await rm(defined(dataDirs.pop()), { recursive: true, force: true });
  }
});

async function tempDataDir(): Promise<string> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-teardown-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

async function freePort(): Promise<number> {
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
  return port;
}

it("releases every resource even when one close rejects", async () => {
  const port = await freePort();
  const node = await startNode({
    host: "127.0.0.1",
    port,
    dataDir: await tempDataDir(),
    mdns: true,
  });

  await expect(node.stop()).rejects.toThrow("simulated discovery close failure");

  const replacement = await startNode({
    host: "127.0.0.1",
    port,
    dataDir: await tempDataDir(),
  });
  expect(replacement.baseUrl).toContain(String(port));
  await replacement.stop();
});

import { randomBytes } from "node:crypto";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

/**
 * mDNS advertises fine but refuses to close. Isolated in its own file because
 * vi.mock is module-wide.
 */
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
    await rm(dataDirs.pop()!, { recursive: true, force: true });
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

/**
 * Every disposer must run even when an earlier one throws, while the error
 * still reaches the caller (cli.ts maps it to exit 1). Closing in sequence
 * without that guarantee strands the HTTP listener and the SQLite handle — and
 * `stop()` memoises its result, so no retry frees them either.
 */
it("releases every resource even when one close rejects", async () => {
  const port = await freePort();
  const node = await startNode({
    host: "127.0.0.1",
    port,
    dataDir: await tempDataDir(),
    mdns: true,
  });

  await expect(node.stop()).rejects.toThrow("simulated discovery close failure");

  // Rebinding the same port proves the HTTP listener was still released.
  const replacement = await startNode({
    host: "127.0.0.1",
    port,
    dataDir: await tempDataDir(),
  });
  expect(replacement.baseUrl).toContain(String(port));
  await replacement.stop();
});

import { createServer, type IncomingHttpHeaders, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createInspectorServer } from "../src/server.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

/** An upstream node that records what it was asked for and answers with HTML. */
async function upstream(): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = [];
  const port = await listen(
    createServer((req, res) => {
      asked.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<script>alert(1)</script>");
    }),
  );
  return { url: `http://127.0.0.1:${port}`, asked };
}

async function inspector(nodeUrl: string): Promise<number> {
  return listen(createInspectorServer({ nodeUrl, host: "127.0.0.1" }));
}

function get(
  port: number,
  path: string,
  host?: string,
): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, headers: host === undefined ? {} : { host } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("mesh-inspector server", () => {
  it("refuses a Host other than the address it is bound to", async () => {
    const node = await upstream();
    const port = await inspector(node.url);

    const rebound = await get(port, "/proxy/v1/stats", `evil.example:${port}`);
    const wrongPort = await get(port, "/proxy/v1/stats", "127.0.0.1:1");
    const own = await get(port, "/proxy/v1/stats", `127.0.0.1:${port}`);

    expect(rebound.status).toBe(403);
    expect(wrongPort.status).toBe(403);
    expect(own.status).toBe(200);
    expect(node.asked).toEqual(["/v1/stats"]);
  });

  it("proxies only the public surfaces", async () => {
    const node = await upstream();
    const port = await inspector(node.url);

    for (const blocked of [
      "/proxy/v1/sessions/session_1/checkpoint",
      "/proxy/v1/execute",
      "/proxy/",
      "/proxy/health/../v1/execute",
    ]) {
      const response = await get(port, blocked);
      expect(response.status, blocked).toBe(404);
      expect(response.body).toBe("not found");
    }
    expect(node.asked).toEqual([]);
  });

  it("serves proxied bodies as JSON that cannot be sniffed into a page", async () => {
    const node = await upstream();
    const port = await inspector(node.url);

    const response = await get(port, "/proxy/health");

    expect(response.headers["content-type"]).toBe("application/json");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
  });

  it("answers a failure with a constant body that leaks no path", async () => {
    const port = await inspector("http://127.0.0.1:1");

    const failed = await get(port, "/proxy/health");
    const missing = await get(port, "/no-such-file.html");

    expect(failed.body).toBe("not found");
    expect(missing.body).toBe("not found");
  });
});

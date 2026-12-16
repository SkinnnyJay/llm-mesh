#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchWithTimeout, readResponseBytesWithLimit } from "@mesh/transport-http";
import { Command } from "commander";

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATIC = path.join(ROOT, "static");

const MAX_INSPECTOR_PORT = 65_535;

const CONTENT_TYPES: ReadonlyArray<readonly [extension: string, type: string]> = [
  [".js", "text/javascript"],
  [".css", "text/css"],
];

async function proxy(res: ServerResponse, nodeUrl: string, targetPath: string): Promise<void> {
  const upstream = await fetchWithTimeout(`${nodeUrl}${targetPath}`);
  const body = Buffer.from(await readResponseBytesWithLimit(upstream));
  res.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") ?? "application/json",
    "cache-control": "no-store",
  });
  res.end(body);
}

async function serveStatic(res: ServerResponse, pathname: string): Promise<void> {
  const file = pathname === "/" || pathname === "" ? "index.html" : pathname.replace(/^\//, "");
  if (file.includes("..")) {
    res.writeHead(HTTP_BAD_REQUEST);
    res.end("bad path");
    return;
  }
  const content = await readFile(path.join(STATIC, file));
  const type = CONTENT_TYPES.find(([extension]) => file.endsWith(extension))?.[1] ?? "text/html";
  res.writeHead(HTTP_OK, { "content-type": type });
  res.end(content);
}

const program = new Command();
program
  .name("mesh-inspector")
  .description("Read-only inspector for a running mesh-node (stats/profile/health/attestation)")
  .requiredOption("--url <url>", "base url of the mesh-node, e.g. http://127.0.0.1:8787")
  .option("--port <port>", "local inspector port", "8799")
  .option("--host <host>", "local bind host", "127.0.0.1")
  .action(async (options: { url: string; port: string; host: string }) => {
    const nodeUrl = options.url.replace(/\/$/, "");
    const port = Number(options.port);
    if (!Number.isInteger(port) || port < 1 || port > MAX_INSPECTOR_PORT) {
      throw new Error(
        `--port must be an integer from 1 to ${MAX_INSPECTOR_PORT}, got "${options.port}"`,
      );
    }
    const host = options.host;

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://${host}:${port}`);
      try {
        if (url.pathname.startsWith("/proxy/")) {
          await proxy(res, nodeUrl, url.pathname.slice("/proxy".length));
        } else {
          await serveStatic(res, url.pathname);
        }
      } catch (error) {
        res.writeHead(HTTP_NOT_FOUND);
        res.end(error instanceof Error ? error.message : "not found");
      }
    });

    await new Promise<void>((resolve) => {
      server.listen(port, host, () => resolve());
    });
    process.stdout.write(`mesh-inspector listening http://${host}:${port} → ${nodeUrl}\n`);
  });

try {
  await program.parseAsync(process.argv);
} catch (error) {
  process.stderr.write(`mesh-inspector: ${(error as Error).message}\n`);
  process.exitCode = 1;
}

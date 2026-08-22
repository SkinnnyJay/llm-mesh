#!/usr/bin/env node
/**
 * mesh-inspector — read-only view of a running node's public surfaces.
 * Proxies /proxy/* to the target node so the browser never needs CORS.
 * Never displays prompts, outputs, or raw checkpoints.
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { fetchWithTimeout, readResponseBytesWithLimit } from "@mesh/transport-http";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATIC = path.join(ROOT, "static");

/** Highest bindable TCP port. */
const MAX_INSPECTOR_PORT = 65_535;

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
      throw new Error(`--port must be an integer from 1 to ${MAX_INSPECTOR_PORT}, got "${options.port}"`);
    }
    const host = options.host;

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://${host}:${port}`);
      try {
        if (url.pathname.startsWith("/proxy/")) {
          const targetPath = url.pathname.slice("/proxy".length);
          const upstream = await fetchWithTimeout(`${nodeUrl}${targetPath}`);
          const body = Buffer.from(await readResponseBytesWithLimit(upstream));
          res.writeHead(upstream.status, {
            "content-type": upstream.headers.get("content-type") ?? "application/json",
            "cache-control": "no-store",
          });
          res.end(body);
          return;
        }

        const file =
          url.pathname === "/" || url.pathname === ""
            ? "index.html"
            : url.pathname.replace(/^\//, "");
        if (file.includes("..")) {
          res.writeHead(400);
          res.end("bad path");
          return;
        }
        const content = await readFile(path.join(STATIC, file));
        const type =
          file.endsWith(".js")
            ? "text/javascript"
            : file.endsWith(".css")
              ? "text/css"
              : "text/html";
        res.writeHead(200, { "content-type": type });
        res.end(content);
      } catch (error) {
        res.writeHead(404);
        res.end(error instanceof Error ? error.message : "not found");
      }
    });

    await new Promise<void>((resolve) => {
      server.listen(port, host, () => resolve());
    });
    process.stdout.write(
      `mesh-inspector listening http://${host}:${port} → ${nodeUrl}\n`,
    );
  });

try {
  await program.parseAsync(process.argv);
} catch (error) {
  // Without this an operator typo surfaces as a Node stack trace.
  process.stderr.write(`mesh-inspector: ${(error as Error).message}\n`);
  process.exitCode = 1;
}

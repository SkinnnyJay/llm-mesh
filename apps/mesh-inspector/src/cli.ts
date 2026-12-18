#!/usr/bin/env node
import { Command } from "commander";
import { createInspectorServer, LOOPBACK_HOST } from "./server.js";

const MAX_INSPECTOR_PORT = 65_535;

const program = new Command();
program
  .name("mesh-inspector")
  .description("Read-only inspector for a running mesh-node (stats/profile/health/attestation)")
  .requiredOption("--url <url>", "base url of the mesh-node, e.g. http://127.0.0.1:8787")
  .option("--port <port>", "local inspector port", "8799")
  .option("--host <host>", "local bind host", LOOPBACK_HOST)
  .action(async (options: { url: string; port: string; host: string }) => {
    const nodeUrl = options.url.replace(/\/$/, "");
    const port = Number(options.port);
    if (!Number.isInteger(port) || port < 1 || port > MAX_INSPECTOR_PORT) {
      throw new Error(
        `--port must be an integer from 1 to ${MAX_INSPECTOR_PORT}, got "${options.port}"`,
      );
    }
    const host = options.host;

    if (host !== LOOPBACK_HOST && host !== "localhost" && host !== "::1") {
      process.stderr.write(
        `mesh-inspector: WARNING listening on ${host}: anyone who can reach it can read this node's stats, profile and attestation. Bind 127.0.0.1 unless you mean this.\n`,
      );
    }

    const server = createInspectorServer({ nodeUrl, host });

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

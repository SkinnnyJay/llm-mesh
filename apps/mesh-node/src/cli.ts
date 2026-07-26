#!/usr/bin/env node
import { Command } from "commander";
import { runDoctor } from "./doctor.js";
import { startNode, type RunningNode } from "./start.js";

const program = new Command();

program.name("mesh-node").description("Run a local mesh node");

program
  .command("start")
  .description("Start an HTTP mesh node with SQLite sessions")
  .option("--host <host>", "bind address", "127.0.0.1")
  .option("--port <port>", "bind port (0 picks a free port)", "8787")
  .option("--data-dir <path>", "directory for node state", "./.mesh-data")
  .option("--executor <name>", "executor to run: fake or ollama", "fake")
  .option("--ollama-url <url>", "base url of the Ollama daemon", "http://127.0.0.1:11434")
  .option("--model <name>", "model name for the ollama executor")
  .option("--peer <url>", "owned peer node to forward work to (repeatable)", collectPeer, [])
  .option(
    "--public-peer <url>",
    "public peer node; never receives private work (repeatable)",
    collectPeer,
    [],
  )
  .option("--insecure", "allow non-loopback cleartext bind (dev only)", false)
  .action(
    async (options: {
      host: string;
      port: string;
      dataDir: string;
      executor: string;
      ollamaUrl: string;
      model?: string;
      peer: string[];
      publicPeer: string[];
      insecure: boolean;
    }) => {
      const node = await startNode({
        host: options.host,
        port: Number(options.port),
        insecure: options.insecure,
        dataDir: options.dataDir,
        executor: options.executor as "fake" | "ollama",
        ollamaUrl: options.ollamaUrl,
        ...(options.model === undefined ? {} : { model: options.model }),
        // Owned peers come first, so private work prefers them.
        peers: [
          ...options.peer.map((baseUrl) => ({ baseUrl, trustProfile: "owned" as const })),
          ...options.publicPeer.map((baseUrl) => ({
            baseUrl,
            trustProfile: "public" as const,
          })),
        ],
      });
      process.stdout.write(`listening ${node.baseUrl}\n`);
      installShutdownHandlers(node);
    },
  );

program
  .command("doctor")
  .description("Check node mesh-readiness; exits non-zero if any check fails")
  .requiredOption("--data-dir <path>", "directory for node state")
  .option("--url <baseUrl>", "base URL of a running node to health-check")
  .action(async (options: { dataDir: string; url?: string }) => {
    const result = await runDoctor({ dataDir: options.dataDir, url: options.url });
    for (const line of result.lines) {
      process.stdout.write(`${line}\n`);
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
  });

function collectPeer(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function installShutdownHandlers(node: RunningNode): void {
  const shutdown = (): void => {
    void node.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

try {
  await program.parseAsync(process.argv);
} catch (error) {
  process.stderr.write(`mesh-node: ${(error as Error).message}\n`);
  process.exitCode = 1;
}

import { createMdnsDiscovery } from "@mesh/discovery-mdns";
import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";
import type { Command } from "commander";

async function discover(timeoutText: string): Promise<void> {
  const timeoutMs = Number(timeoutText);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`--timeout must be a positive integer of milliseconds, got "${timeoutText}"`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const discovery = createMdnsDiscovery({ nodeId: "discover-cli", port: 0 });
  let found = 0;
  try {
    for await (const peer of discovery.browse(controller.signal)) {
      const nodeLabel = peer.nodeId !== undefined ? ` nodeId=${peer.nodeId}` : "";
      process.stdout.write(`peer${nodeLabel} baseUrl=${peer.baseUrl}\n`);
      found++;
    }
  } finally {
    clearTimeout(timer);
    await discovery.close();
  }
  if (found === 0) {
    process.stdout.write("no mesh nodes found\n");
  }
}

function printStats(stats: Record<string, unknown>): void {
  const startedAt =
    typeof stats.startedAtMs === "number"
      ? new Date(stats.startedAtMs).toISOString()
      : String(stats.startedAtMs);
  process.stdout.write(`nodeId:      ${stats.nodeId}\n`);
  process.stdout.write(`startedAt:   ${startedAt}\n`);
  process.stdout.write(`baseUrl:     ${stats.baseUrl}\n`);
  process.stdout.write(`sessions:    ${stats.sessionCount}\n`);
  process.stdout.write(`peers:       ${stats.peerCount}\n`);
  process.stdout.write(`transport:   ${stats.transport}\n`);
}

async function showStats(options: { url: string; json?: boolean }): Promise<void> {
  const res = await fetchWithTimeout(`${options.url}/v1/stats`);
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`stats fetch failed with HTTP ${res.status} from ${options.url}`);
  }
  const stats = (await readJsonWithLimit(res)) as Record<string, unknown>;
  if (options.json) {
    process.stdout.write(`${JSON.stringify(stats)}\n`);
  } else {
    printStats(stats);
  }
}

async function runInspector(options: { url: string; port: string }): Promise<void> {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const path = await import("node:path");
  const inspectorCli = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../mesh-inspector/dist/cli.js",
  );
  const child = spawn(
    process.execPath,
    [inspectorCli, "--url", options.url, "--port", options.port],
    { stdio: "inherit" },
  );
  const code: number = await new Promise((resolve) => {
    child.once("exit", (exitCode) => resolve(exitCode ?? 1));
    child.once("error", () => resolve(1));
  });
  if (code !== 0) process.exitCode = code;
}

export function registerDiscoverCommand(program: Command): void {
  program
    .command("discover")
    .description("Browse for mesh nodes advertised via mDNS on the local network")
    .option("--timeout <ms>", "how long to listen for peers (milliseconds)", "2000")
    .action((options: { timeout: string }) => discover(options.timeout));
}

export function registerInspectionCommands(program: Command): void {
  program
    .command("stats")
    .description("Fetch runtime stats from a running mesh node")
    .requiredOption("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
    .option("--json", "print raw JSON")
    .action(showStats);

  program
    .command("inspector")
    .description("Start the read-only mesh-inspector against a node")
    .requiredOption("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
    .option("--port <port>", "inspector listen port", "8799")
    .action(runInspector);
}

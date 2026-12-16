import { createLogger, resolveLoggerOptions } from "@mesh/logging";
import type { Command } from "commander";
import { defineStartCommand } from "./cli-flags.js";
import type { MergedNodeConfig } from "./config-shape.js";
import { NODE_NAME } from "./defaults.js";
import {
  loadMeshNodeFileConfig,
  mergeNodeConfig,
  NODE_BUILTINS,
  pickNodeCliOverrides,
  presentNodeEnvOverrides,
} from "./file-config.js";
import { type RunningNode, startNode } from "./start.js";
import { toStartOptions } from "./start-options.js";

async function loadMergedConfig(
  options: Record<string, unknown>,
  command: Command,
): Promise<MergedNodeConfig> {
  const loaded = await loadMeshNodeFileConfig(
    typeof options.config === "string" ? { configPath: options.config } : {},
  );
  if (loaded.path !== undefined) {
    process.stdout.write(`using config ${loaded.path}\n`);
  }
  return mergeNodeConfig({
    builtIns: NODE_BUILTINS,
    fromFile: loaded.value,
    fromEnvPresent: presentNodeEnvOverrides(process.env),
    fromCli: pickNodeCliOverrides((name) => command.getOptionValueSource(name), options),
  });
}

function reportStarted(node: RunningNode, merged: MergedNodeConfig): void {
  process.stdout.write(`listening ${node.baseUrl}\n`);
  for (const address of node.libp2pUrls ?? []) {
    if (address !== node.baseUrl) {
      process.stdout.write(`listening ${address}\n`);
    }
  }
  if (merged.mdns) {
    process.stdout.write(
      `mDNS advertised on _mesh-node._tcp (${merged.mdnsHost ?? merged.host}:${new URL(node.baseUrl).port})\n`,
    );
  }
  if (merged.nostr) {
    const accepted = node.nostrRelaysAccepted ?? [];
    process.stdout.write(
      `nostr announced on ${accepted.length}/${merged.nostrRelays.length} relay(s)${
        accepted.length > 0 ? `: ${accepted.join(", ")}` : " — no relay accepted it"
      }\n`,
    );
  }
}

function installShutdownHandlers(node: RunningNode): void {
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void node.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

export function registerStartCommand(program: Command): void {
  defineStartCommand(program).action(async (options: Record<string, unknown>, command: Command) => {
    const merged = await loadMergedConfig(options, command);
    const logger = createLogger(
      resolveLoggerOptions(
        {
          logDir: merged.logDir,
          logName: merged.logName,
          logLevel: merged.logLevel,
        },
        NODE_NAME,
      ),
    );
    const node = await startNode(toStartOptions(merged, logger));
    reportStarted(node, merged);
    installShutdownHandlers(node);
  });
}

import { createLogger, type MeshLogger, resolveLoggerOptions } from "@mesh/logging";
import type { Command } from "commander";
import { CLIENT_NAME } from "./client-name.js";
import {
  CLIENT_BUILTINS,
  loadMeshClientFileConfig,
  type MergedClientConfig,
  mergeClientConfig,
  peekConfigPath,
  pickClientCliOverrides,
  presentClientEnvOverrides,
} from "./file-config.js";

export const OPTION_MESSAGE = "--message <text>";
export const OPTION_URL = "--url <url>";
export const NODE_URL_HELP = "base url of the node, e.g. http://127.0.0.1:8787";
export const OPTION_SESSION_ID = "--session-id <id>";
export const OPTION_CHECKPOINT_TOKEN = "--checkpoint-token <token>";
export const OPTION_EXPECT_NODE_ID = "--expect-node-id <id>";
export const OPTION_JSON = "--json";

export interface CliContext {
  /** Path of the YAML file in use, when one was found. */
  configPath: string | undefined;
  resolveMerged(command: Command, options: Record<string, unknown>): MergedClientConfig;
}

export async function loadCliContext(): Promise<CliContext> {
  const configPath = peekConfigPath();
  const loadedFile = await loadMeshClientFileConfig(configPath === undefined ? {} : { configPath });
  return {
    configPath: loadedFile.path,
    resolveMerged: (command, options) =>
      mergeClientConfig({
        builtIns: CLIENT_BUILTINS,
        fromFile: loadedFile.value,
        fromEnvPresent: presentClientEnvOverrides(process.env),
        fromCli: pickClientCliOverrides((name) => command.getOptionValueSource(name), options),
      }),
  };
}

export function requireUrl(merged: MergedClientConfig): string {
  if (merged.url === undefined) {
    throw new Error("required option '--url <url>' not specified");
  }
  return merged.url;
}

export function requireText(options: Record<string, unknown>, key: string, flag: string): string {
  const value = options[key];
  if (typeof value !== "string") {
    throw new Error(`required option '${flag}' not specified`);
  }
  return value;
}

interface LogFlags {
  logDir?: string;
  logName?: string;
  logLevel?: string;
}

export function buildLogger(flags: LogFlags): MeshLogger {
  return createLogger(
    resolveLoggerOptions(
      { logDir: flags.logDir, logName: flags.logName, logLevel: flags.logLevel },
      CLIENT_NAME,
    ),
  );
}

export function writeStdout(text: string): Promise<void> {
  if (process.stdout.write(text)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      process.stdout.off("drain", onDrain);
      process.stdout.off("error", onError);
    };
    process.stdout.once("drain", onDrain);
    process.stdout.once("error", onError);
  });
}

export function withConfigOption(command: Command): Command {
  return command.option(
    "--config <path>",
    "YAML config file (default: ./mesh-client.yaml or .yml if present)",
  );
}

export function withLogOptions(command: Command): Command {
  return withConfigOption(command)
    .option("--log-dir <path>", "append markdown logs to <path>/<log-name>.md (off unless set)")
    .option("--log-name <name>", "log file stem; one file per process")
    .option("--log-level <level>", "error, warn, info, or debug");
}

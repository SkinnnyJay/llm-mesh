import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import path from "node:path";
import { formatMarkdownEntry } from "./markdown.js";
import { createPino, parseRecords, wrap } from "./pino.js";
import type { CreateLoggerOptions, LogLevel, MeshLogger } from "./types.js";

export { MESH_LOG_FIELD_NAMES } from "./fields.js";
export { createMemoryLogger, type MemoryLogEntry, type MemoryLogger } from "./memory-logger.js";
export type { CreateLoggerOptions, LogLevel, MeshLogger } from "./types.js";

const OWNER_ONLY_DIR_MODE = 0o700;
const OWNER_ONLY_FILE_MODE = 0o600;
const MAX_LOG_NAME_CHARS = 128;

export const LOG_LEVELS: readonly LogLevel[] = ["error", "warn", "info", "debug"];

export function isLogLevel(value: unknown): value is LogLevel {
  return LOG_LEVELS.includes(value as LogLevel);
}

/** Raw `--log-*` / `MESH_LOG_*` values as a CLI hands them over. */
export interface LoggerFlags {
  logDir?: string | undefined;
  logName?: string | undefined;
  logLevel?: string | undefined;
}

/** Turns CLI/env strings into `createLogger` options, rejecting bad levels. */
export function resolveLoggerOptions(flags: LoggerFlags, defaultName: string): CreateLoggerOptions {
  if (flags.logLevel !== undefined && !isLogLevel(flags.logLevel)) {
    throw new Error(
      `invalid log level ${JSON.stringify(flags.logLevel)}; expected one of ${LOG_LEVELS.join(", ")}`,
    );
  }
  if (flags.logName !== undefined) assertLogName(flags.logName);
  return {
    level: flags.logLevel ?? "info",
    name: flags.logName ?? defaultName,
    ...(flags.logDir === undefined ? {} : { logDir: flags.logDir }),
  };
}

const MAX_PENDING_FILE_LOG_WRITES = 1_024;

const SILENT_LOGGER: MeshLogger = {
  child: () => SILENT_LOGGER,
  flush: async () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/** A logger that discards everything; the default when file logs are off. */
export function createSilentLogger(): MeshLogger {
  return SILENT_LOGGER;
}

/**
 * Builds the process logger. Without `logDir` nothing is written anywhere —
 * mesh CLIs keep their terminal output human-only and never mirror logs.
 */
export function createLogger(options: CreateLoggerOptions = {}): MeshLogger {
  if (options.logDir === undefined) return SILENT_LOGGER;

  const name = options.name ?? "mesh";
  assertLogName(name);
  const filePath = path.join(options.logDir, `${name}.md`);
  mkdirSync(options.logDir, { recursive: true, mode: OWNER_ONLY_DIR_MODE });
  chmodSync(options.logDir, OWNER_ONLY_DIR_MODE);
  if (existsSync(filePath)) chmodSync(filePath, OWNER_ONLY_FILE_MODE);

  const sink = createFileLogSink(filePath);
  return wrap(
    createPino(options.level ?? "info", {
      write: sink.write,
    }),
    options.bindings,
    sink.flush,
  );
}

function createFileLogSink(filePath: string): {
  write(chunk: string): void;
  flush(): Promise<void>;
} {
  let pending = Promise.resolve();
  let pendingWrites = 0;
  return {
    write(chunk: string): void {
      if (pendingWrites >= MAX_PENDING_FILE_LOG_WRITES) return;
      const markdown = toMarkdown(chunk);
      pendingWrites += 1;
      pending = pending
        .then(() =>
          appendFile(filePath, markdown, { encoding: "utf8", mode: OWNER_ONLY_FILE_MODE }),
        )
        .catch(() => {
          // A full or unavailable log volume must not stop mesh work.
        })
        .finally(() => {
          pendingWrites -= 1;
        });
    },
    async flush(): Promise<void> {
      await pending;
    },
  };
}

function assertLogName(name: string): void {
  if (
    name.length === 0 ||
    name.length > MAX_LOG_NAME_CHARS ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  ) {
    throw new Error("invalid log name: use a single file stem without path separators");
  }
}

function toMarkdown(chunk: string): string {
  return parseRecords(chunk).map(formatMarkdownEntry).join("");
}

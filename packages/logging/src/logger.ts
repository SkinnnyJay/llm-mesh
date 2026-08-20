import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import path from "node:path";
import pino, { type Logger as PinoLogger } from "pino";
import { formatMarkdownEntry } from "./markdown.js";

export type LogLevel = "error" | "warn" | "info" | "debug";

export interface MeshLogger {
  child(bindings: Record<string, unknown>): MeshLogger;
  /** Waits for accepted file-log writes; safe to call during graceful shutdown. */
  flush(): Promise<void>;
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface CreateLoggerOptions {
  level?: LogLevel;
  /** When set, append markdown entries to `${logDir}/${name}.md`. */
  logDir?: string;
  /** File stem under `logDir`. */
  name?: string;
  bindings?: Record<string, unknown>;
}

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
export function resolveLoggerOptions(
  flags: LoggerFlags,
  defaultName: string,
): CreateLoggerOptions {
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

/**
 * Defense in depth only. The primary control is never putting prompts, model
 * output, secrets, raw checkpoints, or private keys into a log object.
 */
const REDACT_PATHS = [
  "prompt",
  "prompts",
  "output",
  // `text` carries model output (ExecutionEvent) and transcript turns
  // (SessionCheckpoint/SessionRecord). pino's `*` matches exactly one level, so
  // the nested forms have to be listed too.
  "text",
  "secret",
  "apiKey",
  "privateKey",
  "signature",
  "checkpoint",
  "recentMessages",
  "payload",
  "envelope",
  "*.prompt",
  "*.output",
  "*.secret",
  "*.apiKey",
  "*.privateKey",
  "*.signature",
  "*.payload",
  "*.text",
  "*.*.text",
  "*.recentMessages",
  "*.checkpoint",
  "*.envelope",
];

/** Bound queued file writes so a slow filesystem cannot grow process memory. */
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
  mkdirSync(options.logDir, { recursive: true, mode: 0o700 });
  // Logs can expose topology and operational metadata, even with redaction.
  chmodSync(options.logDir, 0o700);
  if (existsSync(filePath)) chmodSync(filePath, 0o600);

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
        .then(() => appendFile(filePath, markdown, { encoding: "utf8", mode: 0o600 }))
        .catch(() => {
          // Logging is optional; a full or unavailable log volume must not stop mesh work.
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
    name.length > 128 ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  ) {
    throw new Error("invalid log name: use a single file stem without path separators");
  }
}

export interface MemoryLogEntry {
  level: LogLevel;
  event: string;
  msg?: string;
  meta: Record<string, unknown>;
}

export interface MemoryLogger {
  logger: MeshLogger;
  /** Every entry that passed the level filter, in order. */
  entries: MemoryLogEntry[];
}

/** In-memory sink for tests; shares the pino level filtering with the real one. */
export function createMemoryLogger(
  options: { level?: LogLevel; bindings?: Record<string, unknown> } = {},
): MemoryLogger {
  const entries: MemoryLogEntry[] = [];
  const logger = wrap(
    createPino(options.level ?? "info", {
      write(chunk: string): void {
        for (const record of parseRecords(chunk)) entries.push(toEntry(record));
      },
    }),
    options.bindings,
  );
  return { logger, entries };
}

function createPino(
  level: LogLevel,
  destination: { write(chunk: string): void },
): PinoLogger {
  return pino(
    {
      level,
      // Drops pid/hostname; mesh logs bind their own component/nodeId.
      base: null,
      redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    },
    destination,
  );
}

function wrap(
  logger: PinoLogger,
  bindings?: Record<string, unknown>,
  flush: () => Promise<void> = async () => {},
): MeshLogger {
  const bound = bindings === undefined ? logger : logger.child(bindings);
  return {
    child: (childBindings) => wrap(bound, childBindings, flush),
    flush,
    debug: (obj, msg) => emit(bound, "debug", obj, msg),
    info: (obj, msg) => emit(bound, "info", obj, msg),
    warn: (obj, msg) => emit(bound, "warn", obj, msg),
    error: (obj, msg) => emit(bound, "error", obj, msg),
  };
}

function emit(
  logger: PinoLogger,
  level: LogLevel,
  obj: object,
  msg: string | undefined,
): void {
  if (msg === undefined) logger[level](obj);
  else logger[level](obj, msg);
}

function toMarkdown(chunk: string): string {
  return parseRecords(chunk).map(formatMarkdownEntry).join("");
}

function parseRecords(chunk: string): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  for (const line of chunk.split("\n")) {
    if (line.trim().length === 0) continue;
    records.push(JSON.parse(line) as Record<string, unknown>);
  }
  return records;
}

const LEVEL_BY_NUMBER: Record<number, LogLevel> = {
  20: "debug",
  30: "info",
  40: "warn",
  50: "error",
};

function toEntry(record: Record<string, unknown>): MemoryLogEntry {
  const { level, time, event, msg, ...meta } = record;
  return {
    level: LEVEL_BY_NUMBER[level as number] ?? "info",
    event: typeof event === "string" ? event : "",
    ...(typeof msg === "string" ? { msg } : {}),
    meta,
  };
}

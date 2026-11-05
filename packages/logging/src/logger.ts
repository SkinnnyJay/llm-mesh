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

/**
 * Every field a mesh log record may carry, and the primary control.
 *
 * REDACT_PATHS is a denylist: it can only censor names someone thought of, and
 * `docs/research/2026-07-27-opentelemetry.md` says not to rely on that. This is
 * the allowlist the sibling observability package already applies to span
 * attributes — a field nobody listed here cannot leak, whatever it is called.
 *
 * The emitted surface is small and closed (about 40 call sites across 18 event
 * names) and every value is a primitive, so the rule is both parts: the key
 * must be listed AND the value must be a primitive. That second half is what
 * stops `{ event, ...checkpoint }` or `{ event, session: record }` — a spread
 * bypasses excess-property checks, so TypeScript alone would not.
 *
 * Adding a field is one line here. The key survives with its value replaced,
 * so an unlisted field shows up as `[UNLISTED]` in the log rather than
 * vanishing silently.
 */
const MESH_LOG_FIELDS = new Set([
  "agentId",
  "baseUrl",
  "checkpointVersion",
  "component",
  "errorCode",
  "event",
  "executor",
  "from",
  "issuerNodeId",
  "libp2pUrl",
  "mdns",
  "message",
  "nodeId",
  "nostr",
  "peer",
  "peerCount",
  "policyDigest",
  "private",
  "reason",
  "relayCount",
  "remainingMs",
  "requestId",
  "sender",
  "sessionId",
  "source",
  "to",
  "transport",
  "trustProfile",
  "url",
  "version",
]);

/** Exposed so a test can prove no call site logs a field this set omits. */
export const MESH_LOG_FIELD_NAMES: readonly string[] = [...MESH_LOG_FIELDS].sort();

const UNLISTED = "[UNLISTED]";

function isPrimitive(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

/**
 * Field names that cannot be written onto the record as-is. Shadowing
 * `valueOf` with a string makes pino throw while serialising, and assigning
 * `__proto__` on a plain object reparents it instead of adding a field — so a
 * caller could crash logging, or change the shape of the record, by choosing a
 * key. None of these is ever a legitimate mesh log field, and dropping them
 * silently would defeat the point of keeping unlisted keys visible, so they
 * are surfaced under a name that is safe to write.
 */
const PROTOTYPE_FIELD_NAMES = new Set(Object.getOwnPropertyNames(Object.prototype));

function writableKey(key: string): string {
  return PROTOTYPE_FIELD_NAMES.has(key) ? `unlisted_${key}` : key;
}

/** Keeps listed primitives; every other field keeps its key and loses its value. */
function safeFields(obj: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    out[writableKey(key)] =
      MESH_LOG_FIELDS.has(key) && isPrimitive(value) ? value : UNLISTED;
  }
  return out;
}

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

export interface RingLogger {
  logger: MeshLogger;
  /** The newest entries, oldest first, at most `limit` of them. */
  entries(): MemoryLogEntry[];
}

/**
 * Keeps the newest `limit` entries in memory, for the admin console's log
 * tail. It goes through the same allowlist and redaction as every other sink,
 * so the tail is as content-free as the file log.
 */
export function createRingLogger(
  options: { limit?: number; level?: LogLevel; bindings?: Record<string, unknown> } = {},
): RingLogger {
  const limit = options.limit ?? 500;
  const ring: MemoryLogEntry[] = [];
  const logger = wrap(
    createPino(options.level ?? "info", {
      write(chunk: string): void {
        for (const record of parseRecords(chunk)) {
          ring.push(toEntry(record));
          if (ring.length > limit) ring.splice(0, ring.length - limit);
        }
      },
    }),
    options.bindings,
  );
  return { logger, entries: () => [...ring] };
}

/** Writes every entry to each logger in turn. */
export function teeLoggers(...loggers: readonly MeshLogger[]): MeshLogger {
  return {
    child: (bindings) => teeLoggers(...loggers.map((logger) => logger.child(bindings))),
    flush: async () => {
      await Promise.all(loggers.map((logger) => logger.flush()));
    },
    debug: (obj, msg) => {
      for (const logger of loggers) logger.debug(obj, msg);
    },
    info: (obj, msg) => {
      for (const logger of loggers) logger.info(obj, msg);
    },
    warn: (obj, msg) => {
      for (const logger of loggers) logger.warn(obj, msg);
    },
    error: (obj, msg) => {
      for (const logger of loggers) logger.error(obj, msg);
    },
  };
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
  const bound =
    bindings === undefined ? logger : logger.child(safeFields(bindings));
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
  const fields = safeFields(obj);
  if (msg === undefined) logger[level](fields);
  else logger[level](fields, msg);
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

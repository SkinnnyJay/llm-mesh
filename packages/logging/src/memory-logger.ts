import { createPino, parseRecords, wrap } from "./pino.js";
import type { LogLevel, MeshLogger } from "./types.js";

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

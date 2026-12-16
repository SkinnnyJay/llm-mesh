import pino, { type Logger as PinoLogger } from "pino";
import { REDACT_PATHS, safeFields } from "./fields.js";
import type { LogLevel, MeshLogger } from "./types.js";

export function createPino(
  level: LogLevel,
  destination: { write(chunk: string): void },
): PinoLogger {
  return pino(
    {
      level,
      base: null,
      redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    },
    destination,
  );
}

export function wrap(
  logger: PinoLogger,
  bindings?: Record<string, unknown>,
  flush: () => Promise<void> = async () => {},
): MeshLogger {
  const bound = bindings === undefined ? logger : logger.child(safeFields(bindings));
  return {
    child: (childBindings) => wrap(bound, childBindings, flush),
    flush,
    debug: (obj, msg) => emit(bound, "debug", obj, msg),
    info: (obj, msg) => emit(bound, "info", obj, msg),
    warn: (obj, msg) => emit(bound, "warn", obj, msg),
    error: (obj, msg) => emit(bound, "error", obj, msg),
  };
}

function emit(logger: PinoLogger, level: LogLevel, obj: object, msg: string | undefined): void {
  const fields = safeFields(obj);
  if (msg === undefined) logger[level](fields);
  else logger[level](fields, msg);
}

export function parseRecords(chunk: string): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  for (const line of chunk.split("\n")) {
    if (line.trim().length === 0) continue;
    records.push(JSON.parse(line) as Record<string, unknown>);
  }
  return records;
}

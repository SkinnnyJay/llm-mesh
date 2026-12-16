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

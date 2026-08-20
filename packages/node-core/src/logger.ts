/** How a node resolves the logger it reports through. */
import { createSilentLogger, type MeshLogger } from "@mesh/logging";
import type { InProcessNodeOptions } from "./types.js";

export function loggerFor(options: InProcessNodeOptions): MeshLogger {
  return options.logger ?? createSilentLogger();
}

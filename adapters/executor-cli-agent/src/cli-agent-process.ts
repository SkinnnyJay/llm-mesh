import { spawn } from "node:child_process";
import { SPAWN_FAILED } from "./cli-agent-stream.js";

export function buildEnv(allowedKeys: Set<string>): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of allowedKeys) {
    const value = process.env[key];
    if (value !== undefined) result[key] = value;
  }
  return result;
}

export function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    // Windows does not support negative process-group ids. taskkill's /T
    // follows children, matching the Unix process-group cleanup below.
    const taskkill = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    taskkill.once("error", () => {
      // The child may already have exited, or taskkill may be unavailable.
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already dead or no permission.
  }
}

export function waitForExit(
  child: ReturnType<typeof spawn>,
): Promise<number | typeof SPAWN_FAILED> {
  return new Promise((resolve) => {
    child.once("exit", (code) => resolve(code ?? 1));
    child.once("error", () => resolve(SPAWN_FAILED));
  });
}

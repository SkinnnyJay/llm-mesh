import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const inspectorCli = path.join(repoRoot, "apps/mesh-inspector/dist/cli.js");

/**
 * --port goes straight to server.listen, which rejects NaN with an internal
 * RangeError and a Node stack trace. An operator typo should get a sentence,
 * not a core dump, and the process should not exit 0 either way.
 */
function run(args: string[]): Promise<{ code: number; stderr: string; stdout: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [inspectorCli, ...args], (error, stdout, stderr) => {
      resolve({
        code: error === null ? 0 : ((error as NodeJS.ErrnoException & { code?: number }).code ?? 1),
        stdout,
        stderr,
      });
    });
  });
}

describe("mesh-inspector --port", () => {
  it.each(["abc", "0", "-1", "1.5", "70000", ""])("rejects %o with a readable message", async (port) => {
    const result = await run(["--url", "http://127.0.0.1:1", "--port", port]);

    expect(result.stderr).toContain("mesh-inspector: --port must be an integer");
    expect(result.stderr).not.toContain("ERR_SOCKET_BAD_PORT");
    expect(result.code).not.toBe(0);
  }, 30_000);

  it("requires --url", async () => {
    const result = await run(["--port", "8799"]);

    expect(result.code).not.toBe(0);
  }, 30_000);
});

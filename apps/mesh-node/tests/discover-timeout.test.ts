import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const nodeCli = path.join(repoRoot, "apps/mesh-node/dist/cli.js");

function run(args: string[]): Promise<{ code: number; stderr: string; stdout: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [nodeCli, ...args], (error, stdout, stderr) => {
      resolve({
        code: error === null ? 0 : ((error as NodeJS.ErrnoException & { code?: number }).code ?? 1),
        stdout,
        stderr,
      });
    });
  });
}

describe("mesh-node discover --timeout", () => {
  it.each(["abc", "0", "-5", "1.5", "NaN", ""])(
    "rejects %o instead of reporting an empty network",
    async (timeout) => {
      const result = await run(["discover", "--timeout", timeout]);

      expect(result.stderr).toContain("--timeout must be a positive integer");
      expect(result.stdout).not.toContain("no mesh nodes found");
      expect(result.code).not.toBe(0);
    },
    30_000,
  );

  it("accepts a positive integer and completes within it", async () => {
    const result = await run(["discover", "--timeout", "300"]);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
  }, 30_000);
});

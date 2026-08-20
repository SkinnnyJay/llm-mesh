/**
 * Sanity checks for scripts that operators are expected to run.
 * No cosign binary is required; these tests only verify that the scripts
 * are present and executable.
 */
import { afterEach, describe, it, expect } from "vitest";
import { accessSync, constants } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

/**
 * Operator-facing scripts. `executable` is data rather than an omitted test, so
 * "deliberately not executable" is distinguishable from "we forgot to check".
 * scripts/lib/local-mesh.sh is sourced, never run, hence 0644.
 */
const OPERATOR_SCRIPTS = [
  { path: "scripts/cosign-verify-blob.sh", executable: true },
  { path: "scripts/chaos-local-mesh.sh", executable: true },
  { path: "scripts/demo-local-mesh.sh", executable: true },
  { path: "scripts/demo-libp2p-mesh.sh", executable: true },
  { path: "scripts/verify-fresh.sh", executable: true },
  { path: "scripts/typecheck.sh", executable: true },
  { path: "scripts/build.sh", executable: true },
  { path: "scripts/clean.sh", executable: true },
  { path: "scripts/lib/local-mesh.sh", executable: false },
] as const;

describe("operator scripts", () => {
  it.each(OPERATOR_SCRIPTS)("$path is present", ({ path }) => {
    expect(() => accessSync(resolve(root, path), constants.F_OK)).not.toThrow();
  });

  it.each(OPERATOR_SCRIPTS.filter((entry) => entry.executable))(
    "$path is executable",
    ({ path }) => {
      expect(() => accessSync(resolve(root, path), constants.X_OK)).not.toThrow();
    },
  );

  it.each(OPERATOR_SCRIPTS.filter((entry) => !entry.executable))(
    "$path is sourced, not executed",
    ({ path }) => {
      expect(() => accessSync(resolve(root, path), constants.X_OK)).toThrow();
    },
  );
});

describe("scripts/build.sh", () => {
  const script = resolve(root, "scripts/build.sh");

  it("exists and is executable", () => {
    expect(() => accessSync(script, constants.F_OK)).not.toThrow();
    expect(() => accessSync(script, constants.X_OK)).not.toThrow();
  });

  it("marks the topological build so workspace prebuild hooks do not rebuild dependencies", async () => {
    const tempDir = await mkdtemp(resolve(os.tmpdir(), "mesh-build-script-"));
    try {
      const calls = resolve(tempDir, "calls.txt");
      const fakeNpm = resolve(tempDir, "npm");
      await writeFile(
        fakeNpm,
        `#!/usr/bin/env bash\nprintf '%s:%s\\n' \"\${MESH_TOPO_BUILD:-}\" \"$*\" >> \"${calls}\"\n`,
      );
      await chmod(fakeNpm, 0o755);

      execFileSync("bash", [script], {
        cwd: root,
        env: { ...process.env, PATH: `${tempDir}:${process.env.PATH ?? ""}` },
      });

      await expect(readFile(calls, "utf8")).resolves.toBe("1:run build:topo\n");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("scripts/typecheck.sh", () => {
  const script = resolve(root, "scripts/typecheck.sh");
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("checks every project directly without rerunning workspace lifecycle hooks", async () => {
    tempDir = await mkdtemp(resolve(os.tmpdir(), "mesh-typecheck-"));
    const calls = resolve(tempDir, "calls.txt");
    const npmCalls = resolve(tempDir, "npm-calls.txt");
    const fakeTsc = resolve(tempDir, "tsc");
    await writeFile(fakeTsc, `#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" >> \"${calls}\"\n`);
    await chmod(fakeTsc, 0o755);
    // Stub npm on PATH so an accidental `npm run build` lands somewhere
    // observable. The old assertion searched the tsc recorder — which npm never
    // writes to — using an asymmetric matcher with toContain, which on an array
    // falls back to strict equality and so could never fail.
    const fakeNpm = resolve(tempDir, "npm");
    await writeFile(
      fakeNpm,
      `#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" >> \"${npmCalls}\"\n`,
    );
    await chmod(fakeNpm, 0o755);

    execFileSync("bash", [script], {
      cwd: root,
      env: {
        ...process.env,
        MESH_TSC_BIN: fakeTsc,
        PATH: `${tempDir}:${process.env.PATH ?? ""}`,
      },
    });

    const checked = (await readFile(calls, "utf8")).trim().split("\n");
    expect(checked).toContain("-p packages/protocol/tsconfig.json --noEmit");
    expect(checked).toContain("-p apps/mesh-client/tsconfig.json --noEmit");
    expect(checked).toContain("-p devtools/mesh-lab/tsconfig.web.json --noEmit");
    await expect(readFile(npmCalls, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("workspace build graph", () => {
  // prebuild lists were hand-maintained and had drifted: packages/sessions and
  // apps/mesh-inspector had none at all despite importing workspace siblings,
  // so `npm run build --workspace mesh-inspector` failed on a clean checkout
  // with TS2307. This derives the expectation from each package's own
  // dependencies rather than a second copy of the graph.
  it("declares every workspace dependency in prebuild", async () => {
    const { readdir } = await import("node:fs/promises");
    const roots = ["packages", "apps", "adapters", "devtools"];
    const gaps: string[] = [];

    for (const rootDir of roots) {
      for (const name of await readdir(resolve(root, rootDir))) {
        const manifest = resolve(root, rootDir, name, "package.json");
        let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string> };
        try {
          pkg = JSON.parse(await readFile(manifest, "utf8")) as typeof pkg;
        } catch {
          continue;
        }
        const workspaceDeps = Object.keys(pkg.dependencies ?? {}).filter(
          (dep) => dep.startsWith("@mesh/") || dep === "mesh-node" || dep === "mesh-client",
        );
        if (workspaceDeps.length === 0) continue;
        const prebuild = pkg.scripts?.prebuild ?? "";
        for (const dep of workspaceDeps) {
          if (!prebuild.includes(dep)) gaps.push(`${rootDir}/${name} → ${dep}`);
        }
      }
    }

    expect(gaps, "workspace dependencies missing from prebuild").toEqual([]);
  });
});

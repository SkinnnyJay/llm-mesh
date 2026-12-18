import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

const OPERATOR_SCRIPTS = [
  { path: "scripts/cosign-verify-blob.sh", executable: true },
  { path: "scripts/chaos-local-mesh.sh", executable: true },
  { path: "scripts/demo-local-mesh.sh", executable: true },
  { path: "scripts/demo-libp2p-mesh.sh", executable: true },
  { path: "scripts/verify-fresh.sh", executable: true },
  { path: "scripts/attest-roundtrip.sh", executable: true },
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
        `#!/usr/bin/env bash\nprintf '%s:%s\\n' "\${MESH_TOPO_BUILD:-}" "$*" >> "${calls}"\n`,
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
    await writeFile(fakeTsc, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${calls}"\n`);
    await chmod(fakeTsc, 0o755);
    const fakeNpm = resolve(tempDir, "npm");
    await writeFile(fakeNpm, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${npmCalls}"\n`);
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

type Manifest = { scripts?: Record<string, string>; dependencies?: Record<string, string> };

async function readManifest(file: string): Promise<Manifest | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Manifest;
  } catch {
    return null;
  }
}

/** Workspace dependencies this manifest does not build before itself. */
function prebuildGaps(label: string, pkg: Manifest): string[] {
  const prebuild = pkg.scripts?.prebuild ?? "";
  return Object.keys(pkg.dependencies ?? {})
    .filter((dep) => dep.startsWith("@mesh/") || dep === "mesh-node" || dep === "mesh-client")
    .filter((dep) => !prebuild.includes(dep))
    .map((dep) => `${label} → ${dep}`);
}

describe("workspace build graph", () => {
  it("declares every workspace dependency in prebuild", async () => {
    const { readdir } = await import("node:fs/promises");
    const roots = ["packages", "apps", "adapters", "devtools"];
    const gaps: string[] = [];

    for (const rootDir of roots) {
      for (const name of await readdir(resolve(root, rootDir))) {
        const pkg = await readManifest(resolve(root, rootDir, name, "package.json"));
        if (pkg !== null) gaps.push(...prebuildGaps(`${rootDir}/${name}`, pkg));
      }
    }

    expect(gaps, "workspace dependencies missing from prebuild").toEqual([]);
  });
});

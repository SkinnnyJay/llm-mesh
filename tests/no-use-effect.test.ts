import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defined } from "./support/defined.js";

const root = path.resolve(import.meta.dirname, "..");
const BIOME = path.join(root, "node_modules", ".bin", "biome");
const projects: string[] = [];

afterEach(async () => {
  while (projects.length > 0) {
    await rm(defined(projects.pop()), { recursive: true, force: true });
  }
});

async function lint(source: string): Promise<{ status: number | null; output: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "biome-probe-"));
  projects.push(dir);
  const config = JSON.parse(await readFile(path.join(root, "biome.json"), "utf8")) as Record<
    string,
    unknown
  >;
  delete config.vcs;
  delete config.$schema;
  await writeFile(path.join(dir, "biome.json"), JSON.stringify(config));
  await cp(path.join(root, "biome"), path.join(dir, "biome"), { recursive: true });
  await writeFile(path.join(dir, "probe.tsx"), source);

  const result = spawnSync(BIOME, ["lint", "--max-diagnostics=50", "probe.tsx"], {
    cwd: dir,
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("the useEffect ban", () => {
  it.each([
    ["a named import", 'import { useEffect } from "react";\nuseEffect(() => {}, []);\n'],
    ["an aliased import", 'import { useEffect as on } from "react";\non(() => {}, []);\n'],
    ["a default import", 'import React from "react";\nReact.useEffect(() => {}, []);\n'],
    ["a namespace import", 'import * as R from "react";\nR.useEffect(() => {}, []);\n'],
    ["destructuring", 'import * as R from "react";\nconst { useEffect } = R;\n'],
    ["a computed member", 'import * as R from "react";\nR["useEffect"](() => {});\n'],
    ["an aliased member", 'import * as R from "react";\nconst on = R.useEffect;\n'],
  ])("fails lint on %s", async (_form, source) => {
    const { status, output } = await lint(source);

    expect(status).not.toBe(0);
    expect(output).toContain("useEffect is banned");
  });

  it("passes a component that uses neither", async () => {
    const { status, output } = await lint(
      'import { useState } from "react";\nexport function A() { const [n] = useState(0); return n; }\n',
    );

    expect(output).not.toContain("useEffect is banned");
    expect(status).toBe(0);
  });
});

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs build script, no declarations
import { buildOrder } from "../scripts/build-topo.mjs";
import { defined } from "./support/defined.js";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

function workspaceDependencies(): Map<string, string[]> {
  const deps = new Map<string, string[]>();
  for (const dir of ["packages", "adapters", "apps", "devtools"]) {
    const base = path.join(repoRoot, dir);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = path.join(base, entry.name, "package.json");
      if (!existsSync(manifest)) continue;
      const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
        name: string;
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
      };
      if (pkg.scripts?.build === undefined) continue;
      deps.set(pkg.name, Object.keys(pkg.dependencies ?? {}));
    }
  }
  return deps;
}

/** Each dependency the order builds no earlier than the workspace that needs it. */
function orderViolations(name: string, dependencies: string[], position: Map<string, number>) {
  return dependencies
    .filter((dependency) => position.has(dependency))
    .filter((dependency) => defined(position.get(dependency)) >= defined(position.get(name)))
    .map((dependency) => `${name} is built before its dependency ${dependency}`);
}

describe("build order", () => {
  const order: string[] = buildOrder();
  const position = new Map(order.map((name, index) => [name, index]));

  it("builds every workspace after all of its workspace dependencies", () => {
    const violations = [...workspaceDependencies()]
      .filter(([name]) => position.has(name))
      .flatMap(([name, dependencies]) => orderViolations(name, dependencies, position));

    expect(violations).toEqual([]);
  });

  it("covers every buildable workspace except the opt-in devtool", () => {
    const buildable = [...workspaceDependencies().keys()].sort();

    expect(order.length).toBeGreaterThan(0);
    expect([...order].sort()).toEqual(buildable.filter((n) => n !== "mesh-lab"));
  });
});

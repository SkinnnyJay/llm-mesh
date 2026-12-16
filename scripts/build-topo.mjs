#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXCLUDED = new Set(["mesh-lab"]);

/** The manifests of the workspaces matched by one `dir/*` pattern. */
function manifestsUnder(pattern) {
  const base = path.join(repoRoot, pattern.replace(/\/\*$/, ""));
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(base, entry.name, "package.json"))
    .filter((manifest) => existsSync(manifest))
    .map((manifest) => JSON.parse(readFileSync(manifest, "utf8")));
}

function readWorkspaces() {
  const root = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const buildable = (root.workspaces ?? [])
    .flatMap(manifestsUnder)
    .filter((pkg) => pkg.scripts?.build !== undefined && !EXCLUDED.has(pkg.name));
  return new Map(buildable.map((pkg) => [pkg.name, Object.keys(pkg.dependencies ?? {})]));
}

function topoSort(workspaces) {
  const names = new Set(workspaces.keys());
  const pending = new Map(
    [...workspaces].map(([name, deps]) => [name, deps.filter((dep) => names.has(dep))]),
  );
  const order = [];

  while (pending.size > 0) {
    const ready = [...pending]
      .filter(([, deps]) => deps.every((dep) => order.includes(dep)))
      .map(([name]) => name)
      .sort();

    if (ready.length === 0) {
      throw new Error(
        `dependency cycle among workspaces: ${[...pending.keys()].sort().join(", ")}`,
      );
    }
    for (const name of ready) {
      order.push(name);
      pending.delete(name);
    }
  }
  return order;
}

export function buildOrder() {
  return topoSort(readWorkspaces());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const order = buildOrder();
  const env = { ...process.env, MESH_TOPO_BUILD: "1" };
  for (const name of order) {
    console.log(`--- build ${name}`);
    execFileSync("npm", ["run", "build", "--workspace", name], {
      cwd: repoRoot,
      env,
      stdio: "inherit",
    });
  }
}

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MESH_LOG_FIELD_NAMES } from "@mesh/logging";
import { describe, expect, it } from "vitest";
import { defined } from "./support/defined.js";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const ROOTS = ["packages", "adapters", "apps", "devtools"];
const SKIP = new Set(["node_modules", "dist", "tests", ".git", ".logs"]);

async function sourceFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await sourceFiles(full)));
    else if (entry.name.endsWith(".ts")) found.push(full);
  }
  return found;
}

function keysOf(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of body) {
    if ("{[(".includes(char)) depth++;
    else if ("}])".includes(char)) depth--;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);

  const keys: string[] = [];
  for (const part of parts) {
    const text = part.trim();
    if (text === "" || text.startsWith("//")) continue;
    if (text.startsWith("...")) {
      for (const match of text.matchAll(/\{\s*([A-Za-z_$][\w$]*)\s*\}/g)) {
        keys.push(defined(match[1]));
      }
      continue;
    }
    const named = /^([A-Za-z_$][\w$]*)\s*(:|$)/.exec(text);
    if (named) keys.push(defined(named[1]));
  }
  return keys;
}

function literalAt(source: string, open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  return "";
}

async function loggedFields(): Promise<Set<string>> {
  const fields = new Set<string>();
  for (const root of ROOTS) {
    for (const file of await sourceFiles(path.join(repoRoot, root))) {
      const source = await readFile(file, "utf8");
      for (const match of source.matchAll(/\.(?:debug|info|warn|error)\(\s*\{/g)) {
        for (const key of keysOf(literalAt(source, defined(match.index) + match[0].length - 1))) {
          fields.add(key);
        }
      }
      for (const match of source.matchAll(/(?:\.child\(|bindings:)\s*\{([^}]*)\}/g)) {
        for (const key of keysOf(defined(match[1]))) fields.add(key);
      }
    }
  }
  return fields;
}

describe("mesh log field allowlist", () => {
  it("covers every field the code actually logs", async () => {
    const allowed = new Set(MESH_LOG_FIELD_NAMES);
    const logged = await loggedFields();

    const unlisted = [...logged].filter((name) => !allowed.has(name)).sort();
    expect(
      unlisted,
      "logged by the code but missing from MESH_LOG_FIELDS, so they log as [UNLISTED]",
    ).toEqual([]);
  });

  it("lists nothing the code never logs", async () => {
    const logged = await loggedFields();

    const unused = MESH_LOG_FIELD_NAMES.filter((name) => !logged.has(name)).sort();
    expect(unused, "allowlisted but never logged").toEqual([]);
  });
});

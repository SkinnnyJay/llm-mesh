#!/usr/bin/env node
/**
 * Fails on a relative markdown link that points at nothing.
 *
 * Docs are the first thing a reader touches and the last thing anyone runs, so
 * a moved file leaves a dead link nobody notices. Only relative targets are
 * checked — external URLs would make this a network test.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LINK = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

// `--others --exclude-standard` as well as tracked files: checking only what
// is committed means a new document cannot fail this gate until after it has
// landed, which is exactly when it stops being cheap to fix.
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.md"], {
  cwd: repoRoot,
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean);

const broken = [];
let checked = 0;

for (const file of files) {
  const text = await readFile(path.join(repoRoot, file), "utf8");
  for (const match of text.matchAll(LINK)) {
    const target = match[1].split("#")[0].trim();
    if (target === "" || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    checked += 1;
    const resolved = path.resolve(repoRoot, path.dirname(file), target);
    if (!existsSync(resolved)) broken.push(`${file} -> ${match[1]}`);
  }
}

if (broken.length > 0) {
  for (const entry of broken) console.error(`broken link: ${entry}`);
  process.exit(1);
}

console.log(`ok  ${checked} relative doc links resolve`);

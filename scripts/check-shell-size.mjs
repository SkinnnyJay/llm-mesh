#!/usr/bin/env node
// Holds shell scripts to the same size limits as the TypeScript sources.
// Neither Biome nor ShellCheck measures file or function length.
// A function is `name() {` through the next `}` at the same indentation.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { workingTreeFiles } from "./working-tree-files.mjs";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MAX_FILE_LINES = 300;
const MAX_FUNCTION_LINES = 60;
const SHELL_PATTERNS = ["*.sh", ".githooks/*"];
const FUNCTION_OPENING = /^(\s*)([A-Za-z_]\w*)\(\)\s*\{(.*)$/;

function functionsIn(lines) {
  const found = [];
  lines.forEach((line, start) => {
    const opening = FUNCTION_OPENING.exec(line);
    if (opening === null) return;
    const [, indent, name, rest] = opening;
    if (rest.trimEnd().endsWith("}")) return;
    const end = lines.indexOf(`${indent}}`, start + 1);
    found.push({ name, line: start + 1, length: end < 0 ? Infinity : end - start + 1 });
  });
  return found;
}

function violationsIn(file) {
  const lines = readFileSync(path.join(repoRoot, file), "utf8").replace(/\n$/, "").split("\n");
  const oversized = functionsIn(lines)
    .filter(({ length }) => length > MAX_FUNCTION_LINES)
    .map(
      ({ name, line, length }) =>
        `${file}:${line}: ${name} is ${length} lines (max ${MAX_FUNCTION_LINES})`,
    );
  if (lines.length > MAX_FILE_LINES) {
    oversized.push(`${file}: ${lines.length} lines (max ${MAX_FILE_LINES})`);
  }
  return oversized;
}

const files = SHELL_PATTERNS.flatMap((pattern) => workingTreeFiles(repoRoot, pattern));
const violations = files.flatMap(violationsIn);

if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exit(1);
}
console.log(`ok  ${files.length} shell scripts are within the size limits`);

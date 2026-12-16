#!/usr/bin/env node
// Fails when one string literal is spelled out three or more times in a package.
// Biome has no rule for this (its noMagicNumbers covers numbers only).

import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { workingTreeFiles } from "./working-tree-files.mjs";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MIN_LENGTH = 4;
const MAX_OCCURRENCES = 2;
const SOURCE_PATTERNS = ["*.ts", "*.tsx", "*.mjs", "*.js"];
const TEST_FILE = /(^|\/)tests\/|\.test\.tsx?$/;

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

/** `packages/domain/src/x.ts` belongs to `packages/domain`; `scripts/x.mjs` to `scripts`. */
function packageOf(file) {
  const parts = file.split("/");
  return parts.length > 2 ? parts.slice(0, 2).join("/") : parts[0];
}

/** Import paths, object keys and type-level literals name things rather than carry values. */
function isStructural(node) {
  const { parent } = node;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return true;
  if (ts.isLiteralTypeNode(parent) || ts.isExternalModuleReference(parent)) return true;
  if (ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword) {
    return true;
  }
  if (ts.isElementAccessExpression(parent)) return parent.argumentExpression === node;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InKeyword) {
    return parent.left === node;
  }
  return parent.name === node;
}

/** True when the type spells out its strings, so no arbitrary `string` is accepted. */
function isStringUnion(type) {
  if (type === undefined) return false;
  const members = type.isUnion() ? type.types : [type];
  return (
    members.some((member) => member.isStringLiteral()) &&
    !members.some((member) => member.flags & ts.TypeFlags.String)
  );
}

/** The type the other side of the comparison or `switch` gives this literal. */
function comparedType(node, checker) {
  const { parent } = node;
  if (ts.isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind)) {
    return checker.getTypeAtLocation(parent.left === node ? parent.right : parent.left);
  }
  if (ts.isCaseClause(parent)) {
    return checker.getTypeAtLocation(parent.parent.parent.expression);
  }
  return undefined;
}

/** A member of a typed union: the compiler already rejects a misspelling. */
function isTypeChecked(node, checker) {
  return (
    isStringUnion(checker.getContextualType(node)) || isStringUnion(comparedType(node, checker))
  );
}

function literalsIn(sourceFile, checker) {
  const found = [];
  const visit = (node) => {
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      node.text.length >= MIN_LENGTH &&
      !isStructural(node) &&
      !isTypeChecked(node, checker)
    ) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      found.push({ text: node.text, line: line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** Compiler options that resolve this package's imports, so union types are known. */
function optionsFor(name) {
  const config = [`${name}/tsconfig.web.json`, `${name}/tsconfig.json`, "tsconfig.base.json"]
    .map((file) => path.join(repoRoot, file))
    .find((file) => ts.sys.fileExists(file));
  const { config: json } = ts.readConfigFile(config, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(json, ts.sys, path.dirname(config));
  return { ...options, allowJs: true, noEmit: true };
}

function repeatedIn(name, files) {
  const program = ts.createProgram(
    files.map((file) => path.join(repoRoot, file)),
    optionsFor(name),
  );
  const checker = program.getTypeChecker();
  const uses = new Map();
  for (const file of files) {
    for (const { text, line } of literalsIn(
      program.getSourceFile(path.join(repoRoot, file)),
      checker,
    )) {
      uses.set(text, [...(uses.get(text) ?? []), `${file}:${line}`]);
    }
  }
  return [...uses].filter(([, places]) => places.length > MAX_OCCURRENCES);
}

const packages = new Map();
for (const file of SOURCE_PATTERNS.flatMap((pattern) => workingTreeFiles(repoRoot, pattern))) {
  if (TEST_FILE.test(file) || !file.includes("/")) continue;
  const name = packageOf(file);
  packages.set(name, [...(packages.get(name) ?? []), file]);
}

let failures = 0;
for (const [name, files] of packages) {
  for (const [text, places] of repeatedIn(name, files)) {
    failures += 1;
    console.error(`${name}: ${JSON.stringify(text)} x${places.length}\n  ${places.join("\n  ")}`);
  }
}

if (failures > 0) {
  console.error(`\n${failures} repeated string literal(s). Name each one once.`);
  process.exit(1);
}
console.log(`ok  no string literal repeats in ${packages.size} packages`);

#!/usr/bin/env node
/**
 * Keeps the test count the docs advertise honest.
 *
 * docs/STATUS.md and docs/SETUP.md quote a number as evidence of what is covered,
 * and it drifted 300 tests behind before anyone noticed — the same class as the
 * config tables, which are gated, and the doc links, which are gated. This is
 * a script rather than a vitest test because it enumerates the suite, and a
 * suite that enumerates itself is a suite that runs twice.
 *
 *   node scripts/check-test-count.mjs
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const DOCS = ["docs/STATUS.md", "docs/SETUP.md"];
const CLAIM = /([\d,]+) tests/g;

const listed = execFileSync("npx", ["vitest", "list"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
  stdio: ["ignore", "pipe", "ignore"],
})
  .split("\n")
  .filter((line) => line.trim().length > 0).length;

let failed = false;
for (const doc of DOCS) {
  const text = readFileSync(new URL(`../${doc}`, import.meta.url), "utf8");
  const claims = [...text.matchAll(CLAIM)].map((match) => ({
    raw: match[1],
    value: Number(match[1].replaceAll(",", "")),
  }));
  if (claims.length === 0) continue;
  for (const claim of claims) {
    if (claim.value !== listed) {
      console.error(
        `fail  ${doc} advertises ${claim.raw} tests; the suite has ${listed}`,
      );
      failed = true;
    }
  }
}

if (failed) {
  console.error("\nRun `npx vitest list | wc -l` and update the docs.");
  process.exit(1);
}
console.log(`ok  docs advertise the ${listed} tests the suite actually has`);

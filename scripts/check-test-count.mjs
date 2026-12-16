#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const MAX_LIST_OUTPUT_BYTES = 0x400_0000;

const DOCS = ["docs/SETUP.md"];
const CLAIM = /([\d,]+) tests/g;

const listed = execFileSync("npx", ["vitest", "list"], {
  encoding: "utf8",
  maxBuffer: MAX_LIST_OUTPUT_BYTES,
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
      console.error(`fail  ${doc} advertises ${claim.raw} tests; the suite has ${listed}`);
      failed = true;
    }
  }
}

if (failed) {
  console.error("\nRun `npx vitest list | wc -l` and update the docs.");
  process.exit(1);
}
console.log(`ok  docs advertise the ${listed} tests the suite actually has`);

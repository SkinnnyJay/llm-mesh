#!/usr/bin/env node
/**
 * Fake ACPX binary for executor-cli-agent tests.
 *
 * Reads the prompt from stdin, then emits one NDJSON "text" line per
 * whitespace-delimited word (with a small delay so the abort test can fire),
 * followed by a "done" line.
 *
 * Special prompts:
 *   "__error__"  → emits a single error line instead of text/done
 *   "__hang__"   → writes one token then hangs forever (tests tree-kill)
 */

import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const lines = [];

rl.on("line", (line) => lines.push(line));
rl.once("close", async () => {
  const prompt = lines.join("\n").trim();

  if (prompt === "__error__") {
    process.stdout.write(JSON.stringify({ type: "error", message: "fake acpx error" }) + "\n");
    process.exit(1);
  }

  const words = prompt.split(/\s+/).filter(Boolean);

  if (prompt === "__hang__") {
    // Emit one token and then hang indefinitely to test orphan kill.
    process.stdout.write(JSON.stringify({ type: "text", text: "token " }) + "\n");
    // Keep process alive — the test's AbortSignal should kill us.
    return;
  }

  for (const word of words) {
    await sleep(5);
    process.stdout.write(JSON.stringify({ type: "text", text: word + " " }) + "\n");
  }
  process.stdout.write(JSON.stringify({ type: "done" }) + "\n");
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

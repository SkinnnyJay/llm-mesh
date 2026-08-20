#!/usr/bin/env node
/**
 * Fake ACPX binary for executor-cli-agent tests.
 *
 * Accepts the same argv shape as acpx 0.5+:
 *   fake-acpx [--format json] [--deny-all] [--json-strict] [--auth-policy fail] <agent> exec [-f -]
 *
 * Reads the prompt from stdin, then emits one mesh-simplified NDJSON
 * "text" line per whitespace-delimited word (with a small delay so the
 * abort test can fire), followed by a "done" line.
 *
 * Special prompts:
 *   "__error__"  → emits a single error line instead of text/done
 *   "__hang__"   → writes one token then hangs forever (tests tree-kill)
 *   "__oversized_line__" → writes an unterminated stdout line (tests memory cap)
 *   "__stderr_flood__" → writes noisy diagnostics before completing
 *   "__unterminated_error__" → error line with NO trailing newline, exits 0
 */

import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const execIdx = args.indexOf("exec");
const agent = execIdx > 0 ? args[execIdx - 1] : undefined;
if (!agent || !["claude", "codex", "cursor"].includes(agent)) {
  process.stderr.write(
    `fake-acpx: expected agent claude|codex|cursor before exec, got ${JSON.stringify(agent)}\n`,
  );
  process.exit(2);
}
if (execIdx < 0) {
  process.stderr.write("fake-acpx: missing exec subcommand\n");
  process.exit(2);
}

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

  if (prompt === "__unterminated_error__") {
    // No trailing newline, and a clean exit code: the executor must still
    // surface the error rather than reporting success.
    process.stdout.write(JSON.stringify({ type: "error", message: "unterminated failure" }));
    return;
  }

  if (prompt === "__oversized_line__") {
    process.stdout.write("x".repeat(300 * 1024));
    return;
  }

  if (prompt === "__stderr_flood__") {
    process.stderr.write("diagnostic ".repeat(128 * 1024));
    process.stdout.write(JSON.stringify({ type: "done" }) + "\n");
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

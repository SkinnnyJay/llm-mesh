#!/usr/bin/env node
/**
 * Fake ACPX binary for executor-cli-agent tests.
 *
 * Accepts the same argv shape as acpx 0.5+:
 *   fake-acpx [--format json] [--deny-all] [--json-strict] [--auth-policy fail] <agent> exec [-f -]
 *
 * Reads the prompt from stdin and, by default, emits the SAME dialect current
 * `acpx --format json` emits: ACP JSON-RPC `session/update` notifications with
 * an `agent_message_chunk`, terminated by a `result.stopReason`. That is what
 * the Executor contract suite exercises, so the contract runs against the wire
 * shape production actually receives rather than a test-only simplification.
 *
 * Special prompts:
 *   "__simplified__"   → mesh-simplified NDJSON (text/done), the bridge dialect
 *   "__error__"        → ACP JSON-RPC error, exits 1
 *   "__auth_error__"   → ACP error "Authentication required" (login-hint path)
 *   "__unterminated_error__" → error line with NO trailing newline, exits 0
 *   "__hang__"         → writes one token then hangs forever (tests tree-kill)
 *   "__oversized_line__" → writes an unterminated stdout line (tests memory cap)
 *   "__stderr_flood__" → writes noisy diagnostics before completing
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

const line = (value) => process.stdout.write(JSON.stringify(value) + "\n");

/** ACP JSON-RPC: one streamed assistant chunk. */
const acpChunk = (text) =>
  line({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });

/** ACP JSON-RPC: terminal result. */
const acpDone = () => line({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });

/** ACP JSON-RPC: terminal error. */
const acpError = (message) =>
  line({ jsonrpc: "2.0", id: 2, error: { code: -32000, message } });

const rl = createInterface({ input: process.stdin });
const lines = [];

rl.on("line", (l) => lines.push(l));
rl.once("close", async () => {
  const prompt = lines.join("\n").trim();
  const words = prompt.split(/\s+/).filter(Boolean);

  if (prompt === "__error__") {
    acpError("fake acpx error");
    process.exit(1);
  }

  if (prompt === "__auth_error__") {
    acpError("Authentication required");
    return;
  }

  if (prompt === "__unterminated_error__") {
    // No trailing newline, and a clean exit code: the executor must still
    // surface the error rather than reporting success.
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "unterminated failure" } }),
    );
    return;
  }

  if (prompt === "__hang__") {
    // Emit one token and then hang indefinitely to test orphan kill.
    acpChunk("token ");
    return;
  }

  if (prompt === "__oversized_line__") {
    process.stdout.write("x".repeat(300 * 1024));
    return;
  }

  if (prompt === "__stderr_flood__") {
    process.stderr.write("diagnostic ".repeat(128 * 1024));
    acpDone();
    return;
  }

  if (prompt === "__simplified__") {
    // The mesh-simplified bridge dialect, kept covered on its own prompt.
    process.stdout.write(JSON.stringify({ type: "text", text: "bridge " }) + "\n");
    process.stdout.write(JSON.stringify({ type: "done" }) + "\n");
    return;
  }

  for (const word of words) {
    await sleep(5);
    acpChunk(word + " ");
  }
  acpDone();
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

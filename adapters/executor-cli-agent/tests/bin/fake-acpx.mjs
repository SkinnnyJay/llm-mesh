#!/usr/bin/env node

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

const line = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

const acpChunk = (text) =>
  line({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });

const acpDone = () => line({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });

const acpError = (message) => line({ jsonrpc: "2.0", id: 2, error: { code: -32000, message } });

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
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32000, message: "unterminated failure" },
      }),
    );
    return;
  }

  if (prompt === "__hang__") {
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
    process.stdout.write(`${JSON.stringify({ type: "text", text: "bridge " })}\n`);
    process.stdout.write(`${JSON.stringify({ type: "done" })}\n`);
    return;
  }

  for (const word of words) {
    await sleep(5);
    acpChunk(`${word} `);
  }
  acpDone();
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

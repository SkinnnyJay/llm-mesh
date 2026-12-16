import { readFile, writeFile } from "node:fs/promises";
import type { Command } from "commander";
import {
  type CliContext,
  OPTION_CHECKPOINT_TOKEN,
  OPTION_SESSION_ID,
  OPTION_URL,
  requireText,
  requireUrl,
  withConfigOption,
} from "./cli-context.js";
import { fetchCheckpoint, rehydrate } from "./failover.js";

async function getCheckpoint(
  settings: CliContext,
  options: Record<string, unknown>,
  command: Command,
): Promise<void> {
  const merged = settings.resolveMerged(command, options);
  const url = requireUrl(merged);
  const sessionId = requireText(options, "sessionId", OPTION_SESSION_ID);
  const checkpoint = await fetchCheckpoint(url, sessionId, {
    ...(merged.checkpointToken === undefined ? {} : { token: merged.checkpointToken }),
  });
  if (checkpoint === null) {
    throw new Error(`no checkpoint found for session ${sessionId} on ${url}`);
  }
  const json = JSON.stringify(checkpoint, null, 2);
  if (typeof options.out === "string") {
    await writeFile(options.out, json, "utf8");
    process.stderr.write(`checkpoint written to ${options.out}\n`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function rehydrateFile(
  settings: CliContext,
  options: Record<string, unknown>,
  command: Command,
): Promise<void> {
  const merged = settings.resolveMerged(command, options);
  const url = requireUrl(merged);
  const file = requireText(options, "file", "--file <path>");
  const raw = await readFile(file, "utf8");
  const checkpoint = JSON.parse(raw) as unknown;
  await rehydrate(url, checkpoint as Parameters<typeof rehydrate>[1]);
  process.stderr.write(`rehydrated session onto ${url}\n`);
}

export function registerCheckpointCommands(program: Command, context: CliContext): void {
  const checkpointCmd = program
    .command("checkpoint")
    .description("Inspect or migrate session checkpoints");

  withConfigOption(
    checkpointCmd
      .command("get")
      .description("Fetch the signed checkpoint for a session and write it to a file or stdout")
      .option(OPTION_URL, "base url of the node")
      .requiredOption(OPTION_SESSION_ID, "session id to export")
      .option("--out <file>", "write JSON to this file (defaults to stdout)")
      .option(
        OPTION_CHECKPOINT_TOKEN,
        "shared secret for a node that guards its checkpoint export",
      ),
  ).action((options: Record<string, unknown>, command: Command) =>
    getCheckpoint(context, options, command),
  );
  withConfigOption(
    checkpointCmd
      .command("rehydrate")
      .description("POST a checkpoint JSON file to a node so it can continue the session")
      .option(OPTION_URL, "base url of the target node")
      .requiredOption("--file <path>", "path to a checkpoint JSON file"),
  ).action((options: Record<string, unknown>, command: Command) =>
    rehydrateFile(context, options, command),
  );
}

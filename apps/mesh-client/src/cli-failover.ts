import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { chat } from "./chat.js";
import { buildLogger, type CliContext, requireText, withLogOptions } from "./cli-context.js";
import { fetchCheckpoint, rehydrate } from "./failover.js";
import type { MergedClientConfig } from "./file-config.js";

type Checkpoint = Parameters<typeof rehydrate>[1];

/** The checkpoint to continue from: a saved file, or the original node's export. */
async function sourceCheckpoint(
  options: Record<string, unknown>,
  sessionId: string,
  merged: MergedClientConfig,
): Promise<Checkpoint> {
  if (typeof options.checkpoint === "string") {
    const raw = await readFile(options.checkpoint, "utf8");
    return JSON.parse(raw) as Checkpoint;
  }
  const fetched = await fetchCheckpoint(options.from as string, sessionId, {
    ...(merged.checkpointToken === undefined ? {} : { token: merged.checkpointToken }),
  });
  if (fetched === null) {
    throw new Error(`no checkpoint found for session ${sessionId} on ${options.from}`);
  }
  return fetched;
}

async function runFailover(
  settings: CliContext,
  options: Record<string, unknown>,
  command: Command,
): Promise<void> {
  const merged = settings.resolveMerged(command, options);
  if (options.from === undefined && options.checkpoint === undefined) {
    throw new Error("either --from or --checkpoint is required");
  }
  const to = requireText(options, "to", "--to <url>");
  const sessionId = requireText(options, "sessionId", "--session-id <id>");
  const message = requireText(options, "message", "--message <text>");

  const logger = buildLogger(merged);
  try {
    const checkpoint = await sourceCheckpoint(options, sessionId, merged);

    await rehydrate(to, checkpoint);
    logger.warn({
      event: "client.failover",
      sessionId: sessionId,
      ...(typeof options.from === "string" ? { from: options.from } : {}),
      to: to,
      source: typeof options.checkpoint === "string" ? "file" : "peer",
    });
    process.stderr.write(`rehydrated session ${sessionId} onto ${to}\n`);

    const answer = await chat(
      {
        url: to,
        message: message,
        sessionId: sessionId,
        private: options.private === true,
        requireAttestation: merged.requireAttestation,
        ...(merged.expectNodeId !== undefined ? { expectedNodeId: merged.expectNodeId } : {}),
        ...(merged.stateDir !== undefined ? { stateDir: merged.stateDir } : {}),
        ...(merged.grant !== undefined ? { grantPath: merged.grant } : {}),
      },
      logger,
    );
    process.stdout.write(`${answer}\n`);
  } finally {
    await logger.flush();
  }
}

export function registerFailoverCommand(program: Command, context: CliContext): void {
  withLogOptions(
    program
      .command("failover")
      .description(
        "Fetch a checkpoint from a dying node and continue the session on a replacement node",
      )
      .requiredOption("--to <url>", "base url of the replacement node")
      .requiredOption("--session-id <id>", "session id to migrate")
      .requiredOption("--message <text>", "next message to send after failover")
      .option("--private", "mark the continued turn private so it never reaches a public peer")
      .option("--state-dir <dir>", "directory holding this client's identity and checkpoints")
      .option(
        "--grant <path>",
        "capability grant to present on the continued turn; requires --state-dir",
      )
      .option("--from <url>", "base url of the original node to pull checkpoint from")
      .option("--checkpoint <file>", "use a saved checkpoint file instead of fetching from --from")
      .option(
        "--checkpoint-token <token>",
        "shared secret for a node that guards its checkpoint export",
      )
      .option(
        "--require-attestation",
        "challenge–response attest before the continued turn (off by default)",
        false,
      )
      .option(
        "--expect-node-id <id>",
        "with --require-attestation, require evidence.nodeId to match",
      ),
  ).action((options: Record<string, unknown>, command: Command) =>
    runFailover(context, options, command),
  );
}

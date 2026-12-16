import { randomUUID } from "node:crypto";
import type { MeshLogger } from "@mesh/logging";
import type { Command } from "commander";
import { chatWithFailover } from "./auto-failover.js";
import { chat } from "./chat.js";
import {
  buildLogger,
  type CliContext,
  NODE_URL_HELP,
  OPTION_CHECKPOINT_TOKEN,
  OPTION_EXPECT_NODE_ID,
  OPTION_MESSAGE,
  OPTION_SESSION_ID,
  OPTION_URL,
  requireText,
  requireUrl,
  withLogOptions,
  writeStdout,
} from "./cli-context.js";
import type { MergedClientConfig } from "./file-config.js";

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

interface ChatRequest {
  url: string;
  message: string;
  sessionId: string;
  private: boolean;
}

async function sendChat(
  request: ChatRequest,
  merged: MergedClientConfig,
  logger: MeshLogger,
): Promise<void> {
  const { url, message, sessionId } = request;
  const attestOpts = {
    requireAttestation: merged.requireAttestation,
    ...(merged.expectNodeId !== undefined ? { expectedNodeId: merged.expectNodeId } : {}),
  };
  const grantOpts = merged.grant !== undefined ? { grantPath: merged.grant } : {};
  if (merged.fallbackUrls.length > 0 || merged.stateDir !== undefined) {
    // A retry can restart a request from its checkpoint. Buffer its answer
    // until an attempt succeeds so users never see duplicated partial text.
    const answer = await chatWithFailover(
      {
        urls: [url, ...merged.fallbackUrls],
        message,
        sessionId,
        private: request.private,
        ...attestOpts,
        ...(merged.stateDir !== undefined ? { stateDir: merged.stateDir } : {}),
        ...grantOpts,
        ...(merged.checkpointToken !== undefined
          ? { checkpointToken: merged.checkpointToken }
          : {}),
      },
      logger,
    );
    await writeStdout(`${answer}\n`);
    return;
  }
  await chat({ ...request, ...attestOpts, ...grantOpts }, logger, {
    onEvent: async (event) => {
      if (event.type === "token") await writeStdout(event.text);
    },
  });
  await writeStdout("\n");
}

async function runChat(
  settings: CliContext,
  options: Record<string, unknown>,
  command: Command,
): Promise<void> {
  const merged = settings.resolveMerged(command, options);
  const url = requireUrl(merged);
  const message = requireText(options, "message", OPTION_MESSAGE);
  const sessionId =
    typeof options.sessionId === "string" ? options.sessionId : `session_${randomUUID()}`;
  if (typeof options.sessionId !== "string") {
    process.stderr.write(`sessionId=${sessionId}\n`);
  }
  // Checked here, not only in chat(): with --fallback-url the failover path
  // classifies chat()'s throw as retryable, reports the primary node as
  // unreachable, and buries a local flag mistake behind a network story.
  if (merged.grant !== undefined && merged.stateDir === undefined) {
    throw new Error(
      "mesh-client: --grant requires --state-dir; a grant names a subject, and without a persistent key there is no stable subject to name",
    );
  }
  const logger = buildLogger(merged);
  try {
    const request: ChatRequest = {
      url,
      message,
      sessionId,
      private: options.private === true,
    };
    await sendChat(request, merged, logger);
  } finally {
    await logger.flush();
  }
}

export function registerChatCommand(program: Command, context: CliContext): void {
  withLogOptions(
    program
      .command("chat")
      .description("Send a signed prompt and print the streamed answer")
      .option(OPTION_URL, NODE_URL_HELP)
      .requiredOption(OPTION_MESSAGE, "prompt to send")
      .option(
        OPTION_SESSION_ID,
        "session id to continue (generated and printed to stderr if omitted)",
      )
      .option("--private", "mark the prompt private so it never reaches a public peer")
      .option(
        "--fallback-url <url>",
        "fallback node URL (repeatable); enables auto-failover",
        collect,
        [],
      )
      .option("--state-dir <dir>", "directory for caching checkpoints; enables auto-failover")
      .option(
        "--grant <path>",
        "capability grant to present (from `mesh-node grant issue`); requires --state-dir",
      )
      .option(OPTION_CHECKPOINT_TOKEN, "shared secret for nodes that guard their checkpoint export")
      .option(
        "--require-attestation",
        "challenge–response attest before sending the prompt (off by default)",
        false,
      )
      .option(
        OPTION_EXPECT_NODE_ID,
        "with --require-attestation, require evidence.nodeId to match",
      ),
  ).action((options: Record<string, unknown>, command: Command) =>
    runChat(context, options, command),
  );
}

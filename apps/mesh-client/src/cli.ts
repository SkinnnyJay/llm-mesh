#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Command } from "commander";
import { createLogger, resolveLoggerOptions, type MeshLogger } from "@mesh/logging";
import { chat } from "./chat.js";
import { chatWithFailover } from "./auto-failover.js";
import { clientEnvDefaults, loadMeshEnv } from "./env.js";
import { fetchCheckpoint, rehydrate } from "./failover.js";
import { PONG_RESPONSE, ping, pingDetailed } from "./ping.js";
import { fetchNodeProfile, formatNodeProfile } from "./profile.js";

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

loadMeshEnv();
const env = clientEnvDefaults();

interface LogFlags {
  logDir?: string;
  logName?: string;
  logLevel?: string;
}

function buildLogger(flags: LogFlags): MeshLogger {
  return createLogger(
    resolveLoggerOptions(
      { logDir: flags.logDir, logName: flags.logName, logLevel: flags.logLevel },
      "mesh-client",
    ),
  );
}

function withLogOptions(command: Command): Command {
  return command
    .option(
      "--log-dir <path>",
      "append markdown logs to <path>/<log-name>.md (off unless set)",
      env.logDir,
    )
    .option("--log-name <name>", "log file stem; one file per process", env.logName)
    .option("--log-level <level>", "error, warn, info, or debug", env.logLevel);
}

const program = new Command();

program.name("mesh-client").description("Talk to a mesh node");

program
  .command("ping")
  .description("Send a signed PING! and expect PONG!")
  .requiredOption("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787", env.url)
  .option("--json", "print detailed result as JSON including rttMs and nodeId")
  .action(async (options: { url: string; json?: boolean }) => {
    if (options.json) {
      const result = await pingDetailed(options.url);
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      const text = await ping(options.url);
      if (text !== PONG_RESPONSE) {
        throw new Error(`expected ${PONG_RESPONSE} but received ${JSON.stringify(text)}`);
      }
      process.stdout.write(`${PONG_RESPONSE}\n`);
    }
  });

withLogOptions(
  program
    .command("chat")
    .description("Send a signed prompt and print the streamed answer")
    .requiredOption("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787", env.url)
    .requiredOption("--message <text>", "prompt to send")
    .option("--session-id <id>", "session id to continue (generated and printed to stderr if omitted)")
    .option("--private", "mark the prompt private so it never reaches a public peer")
    .option("--fallback-url <url>", "fallback node URL (repeatable); enables auto-failover", collect, [])
    .option("--state-dir <dir>", "directory for caching checkpoints; enables auto-failover")
    .option(
      "--checkpoint-token <token>",
      "shared secret for nodes that guard their checkpoint export",
      env.checkpointToken,
    ),
).action(
  async (
    options: LogFlags & {
      url: string;
      message: string;
      sessionId?: string;
      private?: boolean;
      fallbackUrl: string[];
      stateDir?: string;
      checkpointToken?: string;
    },
  ) => {
    const sessionId = options.sessionId ?? `session_${randomUUID()}`;
    if (options.sessionId === undefined) {
      process.stderr.write(`sessionId=${sessionId}\n`);
    }
    const logger = buildLogger(options);
    const useFailover = options.fallbackUrl.length > 0 || options.stateDir !== undefined;
    const failoverOpts = {
      urls: [options.url, ...options.fallbackUrl],
      message: options.message,
      sessionId,
      private: options.private ?? false,
      ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      ...(options.checkpointToken !== undefined
        ? { checkpointToken: options.checkpointToken }
        : {}),
    };
    const answer = useFailover
      ? await chatWithFailover(failoverOpts, logger)
      : await chat(
          {
            url: options.url,
            message: options.message,
            sessionId,
            private: options.private ?? false,
          },
          logger,
        );
    process.stdout.write(`${answer}\n`);
  },
);

program
  .command("profile")
  .description("Fetch and verify a node's signed public profile")
  .requiredOption("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787", env.url)
  .option("--json", "print the verified profile as JSON")
  .action(async (options: { url: string; json?: boolean }) => {
    const profile = await fetchNodeProfile(options.url);
    process.stdout.write(
      options.json
        ? `${JSON.stringify(profile)}\n`
        : `${formatNodeProfile(profile)}\n`,
    );
  });

const checkpointCmd = program.command("checkpoint").description("Inspect or migrate session checkpoints");

checkpointCmd
  .command("get")
  .description("Fetch the signed checkpoint for a session and write it to a file or stdout")
  .requiredOption("--url <url>", "base url of the node", env.url)
  .requiredOption("--session-id <id>", "session id to export")
  .option("--out <file>", "write JSON to this file (defaults to stdout)")
  .option(
    "--checkpoint-token <token>",
    "shared secret for a node that guards its checkpoint export",
    env.checkpointToken,
  )
  .action(async (options: { url: string; sessionId: string; out?: string; checkpointToken?: string }) => {
    const checkpoint = await fetchCheckpoint(options.url, options.sessionId, {
      ...(options.checkpointToken === undefined
        ? {}
        : { token: options.checkpointToken }),
    });
    if (checkpoint === null) {
      throw new Error(`no checkpoint found for session ${options.sessionId} on ${options.url}`);
    }
    const json = JSON.stringify(checkpoint, null, 2);
    if (options.out !== undefined) {
      await writeFile(options.out, json, "utf8");
      process.stderr.write(`checkpoint written to ${options.out}\n`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  });

checkpointCmd
  .command("rehydrate")
  .description("POST a checkpoint JSON file to a node so it can continue the session")
  .requiredOption("--url <url>", "base url of the target node", env.url)
  .requiredOption("--file <path>", "path to a checkpoint JSON file")
  .action(async (options: { url: string; file: string }) => {
    const raw = await readFile(options.file, "utf8");
    const checkpoint = JSON.parse(raw) as unknown;
    await rehydrate(options.url, checkpoint as Parameters<typeof rehydrate>[1]);
    process.stderr.write(`rehydrated session onto ${options.url}\n`);
  });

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
    .option("--from <url>", "base url of the original node to pull checkpoint from")
    .option("--checkpoint <file>", "use a saved checkpoint file instead of fetching from --from")
    .option(
      "--checkpoint-token <token>",
      "shared secret for a node that guards its checkpoint export",
      env.checkpointToken,
    ),
).action(
  async (
    options: LogFlags & {
      to: string;
      sessionId: string;
      message: string;
      private?: boolean;
      from?: string;
      checkpoint?: string;
      checkpointToken?: string;
    },
  ) => {
    if (options.from === undefined && options.checkpoint === undefined) {
      throw new Error("either --from or --checkpoint is required");
    }

    const logger = buildLogger(options);
    let checkpoint: Parameters<typeof rehydrate>[1];
    if (options.checkpoint !== undefined) {
      const raw = await readFile(options.checkpoint, "utf8");
      checkpoint = JSON.parse(raw) as Parameters<typeof rehydrate>[1];
    } else {
      const fetched = await fetchCheckpoint(options.from!, options.sessionId, {
        ...(options.checkpointToken === undefined
          ? {}
          : { token: options.checkpointToken }),
      });
      if (fetched === null) {
        throw new Error(
          `no checkpoint found for session ${options.sessionId} on ${options.from}`,
        );
      }
      checkpoint = fetched;
    }

    await rehydrate(options.to, checkpoint);
    logger.warn({
      event: "client.failover",
      sessionId: options.sessionId,
      ...(options.from === undefined ? {} : { from: options.from }),
      to: options.to,
      source: options.checkpoint === undefined ? "peer" : "file",
    });
    process.stderr.write(`rehydrated session ${options.sessionId} onto ${options.to}\n`);

    const answer = await chat(
      {
        url: options.to,
        message: options.message,
        sessionId: options.sessionId,
        private: options.private ?? false,
      },
      logger,
    );
    process.stdout.write(`${answer}\n`);
  },
);

try {
  await program.parseAsync(process.argv);
} catch (error) {
  process.stderr.write(`mesh-client: ${(error as Error).message}\n`);
  process.exitCode = 1;
}

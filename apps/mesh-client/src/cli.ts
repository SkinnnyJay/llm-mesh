#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Command } from "commander";
import { createLogger, resolveLoggerOptions, type MeshLogger } from "@mesh/logging";
import { chat } from "./chat.js";
import { chatWithFailover } from "./auto-failover.js";
import { loadMeshEnv } from "./env.js";
import {
  CLIENT_BUILTINS,
  loadMeshClientFileConfig,
  mergeClientConfig,
  peekConfigPath,
  pickClientCliOverrides,
  presentClientEnvOverrides,
  type MergedClientConfig,
} from "./file-config.js";
import { fetchCheckpoint, rehydrate } from "./failover.js";
import { PONG_RESPONSE, ping, pingDetailed } from "./ping.js";
import {
  fetchAndVerifyAttestation,
  formatAttestation,
} from "./attest.js";
import { fetchNodeProfile, formatNodeProfile } from "./profile.js";
import { bootstrapOtel } from "./otel.js";

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

loadMeshEnv();
bootstrapOtel();

const configPath = peekConfigPath();
const loadedFile = await loadMeshClientFileConfig(
  configPath === undefined ? {} : { configPath },
);
/**
 * The node url may legitimately come from a flag, YAML, or MESH_NODE_URL, so
 * the requirement is enforced here rather than by Commander: a `requiredOption`
 * carrying a config-derived default can never fire its own mandatory check.
 */
function requireUrl(merged: MergedClientConfig): string {
  if (merged.url === undefined) {
    throw new Error("required option '--url <url>' not specified");
  }
  return merged.url;
}

function resolveMerged(
  command: Command,
  options: Record<string, unknown>,
): MergedClientConfig {
  return mergeClientConfig({
    builtIns: CLIENT_BUILTINS,
    fromFile: loadedFile.value,
    fromEnvPresent: presentClientEnvOverrides(process.env),
    fromCli: pickClientCliOverrides(
      (name) => command.getOptionValueSource(name),
      options,
    ),
  });
}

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

function writeStdout(text: string): Promise<void> {
  if (process.stdout.write(text)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      process.stdout.off("drain", onDrain);
      process.stdout.off("error", onError);
    };
    process.stdout.once("drain", onDrain);
    process.stdout.once("error", onError);
  });
}

function withConfigOption(command: Command): Command {
  // Absorbs `--config` after the subcommand; loading already happened via argv peek.
  return command.option(
    "--config <path>",
    "YAML config file (default: ./mesh-client.yaml or .yml if present)",
  );
}

function withLogOptions(command: Command): Command {
  return withConfigOption(command)
    .option(
      "--log-dir <path>",
      "append markdown logs to <path>/<log-name>.md (off unless set)",
    )
    .option("--log-name <name>", "log file stem; one file per process")
    .option("--log-level <level>", "error, warn, info, or debug");
}

const program = new Command();

program
  .name("mesh-client")
  .description("Talk to a mesh node")
  .option("--config <path>", "YAML config file (default: ./mesh-client.yaml or .yml if present)")
  .hook("preAction", () => {
    if (loadedFile.path !== undefined) {
      process.stderr.write(`using config ${loadedFile.path}\n`);
    }
  });

withConfigOption(
  program
    .command("ping")
    .description("Send a signed PING! and expect PONG!")
    .option("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
    .option("--json", "print detailed result as JSON including rttMs and nodeId"),
).action(async (options: Record<string, unknown>, command: Command) => {
    const merged = resolveMerged(command, options);
    const url = requireUrl(merged);
    if (options.json === true) {
      const result = await pingDetailed(url);
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      const text = await ping(url);
      if (text !== PONG_RESPONSE) {
        throw new Error(`expected ${PONG_RESPONSE} but received ${JSON.stringify(text)}`);
      }
      process.stdout.write(`${PONG_RESPONSE}\n`);
    }
  },
);

withLogOptions(
  program
    .command("chat")
    .description("Send a signed prompt and print the streamed answer")
    .option("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
    .requiredOption("--message <text>", "prompt to send")
    .option("--session-id <id>", "session id to continue (generated and printed to stderr if omitted)")
    .option("--private", "mark the prompt private so it never reaches a public peer")
    .option("--fallback-url <url>", "fallback node URL (repeatable); enables auto-failover", collect, [])
    .option("--state-dir <dir>", "directory for caching checkpoints; enables auto-failover")
    .option(
      "--grant <path>",
      "capability grant to present (from `mesh-node grant issue`); requires --state-dir",
    )
    .option(
      "--checkpoint-token <token>",
      "shared secret for nodes that guard their checkpoint export",
    )
    .option(
      "--require-attestation",
      "challenge–response attest before sending the prompt (off by default)",
      false,
    )
    .option(
      "--expect-node-id <id>",
      "with --require-attestation, require evidence.nodeId to match",
    ),
).action(async (options: Record<string, unknown>, command: Command) => {
    const merged = resolveMerged(command, options);
    const url = requireUrl(merged);
    const message = options.message;
    if (typeof message !== "string") {
      throw new Error("required option '--message <text>' not specified");
    }
    const sessionId =
      typeof options.sessionId === "string"
        ? options.sessionId
        : `session_${randomUUID()}`;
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
      const useFailover =
        merged.fallbackUrls.length > 0 || merged.stateDir !== undefined;
      const attestOpts = {
        requireAttestation: merged.requireAttestation,
        ...(merged.expectNodeId !== undefined
          ? { expectedNodeId: merged.expectNodeId }
          : {}),
      };
      const failoverOpts = {
        urls: [url, ...merged.fallbackUrls],
        message,
        sessionId,
        private: options.private === true,
        ...attestOpts,
        ...(merged.stateDir !== undefined ? { stateDir: merged.stateDir } : {}),
        ...(merged.grant !== undefined ? { grantPath: merged.grant } : {}),
        ...(merged.checkpointToken !== undefined
          ? { checkpointToken: merged.checkpointToken }
          : {}),
      };
      if (useFailover) {
        // A retry can restart a request from its checkpoint. Buffer its answer
        // until an attempt succeeds so users never see duplicated partial text.
        const answer = await chatWithFailover(failoverOpts, logger);
        await writeStdout(`${answer}\n`);
        return;
      }
      await chat(
        {
          url: url,
          message,
          sessionId,
          private: options.private === true,
          ...attestOpts,
          ...(merged.grant !== undefined ? { grantPath: merged.grant } : {}),
        },
        logger,
        {
          onEvent: async (event) => {
            if (event.type === "token") await writeStdout(event.text);
          },
        },
      );
      await writeStdout("\n");
    } finally {
      await logger.flush();
    }
  });

withConfigOption(
  program
    .command("profile")
    .description("Fetch and verify a node's signed public profile")
    .option("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
    .option("--json", "print the verified profile as JSON"),
).action(async (options: Record<string, unknown>, command: Command) => {
    const merged = resolveMerged(command, options);
    const url = requireUrl(merged);
    const profile = await fetchNodeProfile(url);
    process.stdout.write(
      options.json === true
        ? `${JSON.stringify(profile)}\n`
        : `${formatNodeProfile(profile)}\n`,
    );
  },
);

withConfigOption(
  program
    .command("attest")
    .description(
      "Challenge–response (or advisory) attestation fetch + local verify; claims stay self-declared",
    )
    .option("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
    .option("--json", "print the verified evidence as JSON")
    .option("--challenge <string>", "nonce to bind (default: random 32 hex chars)")
    .option("--max-age-ms <n>", "reject evidence older than N ms", "60000")
    .option("--expect-node-id <id>", "require evidence.nodeId to match")
    .option(
      "--advisory",
      "use GET /v1/attestation without a challenge (clock freshness only)",
      false,
    ),
).action(async (options: Record<string, unknown>, command: Command) => {
    const merged = resolveMerged(command, options);
    const url = requireUrl(merged);
    const maxAgeRaw = options.maxAgeMs;
    const maxAgeMs = typeof maxAgeRaw === "string" ? Number(maxAgeRaw) : 60_000;
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
      throw new Error("option '--max-age-ms <n>' must be a positive number");
    }
    const evidence = await fetchAndVerifyAttestation(url, {
      maxAgeMs,
      advisory: options.advisory === true,
      ...(typeof options.challenge === "string"
        ? { challenge: options.challenge }
        : {}),
      // From merged config, not the raw flag: expectNodeId is a documented
      // YAML key and MESH_EXPECT_NODE_ID, and attest is the one command whose
      // job is verifying node identity — it must honour a configured pin.
      ...(merged.expectNodeId !== undefined
        ? { expectedNodeId: merged.expectNodeId }
        : {}),
    });
    process.stdout.write(
      options.json === true
        ? `${JSON.stringify(evidence)}\n`
        : `${formatAttestation(evidence)}\n`,
    );
  },
);

const checkpointCmd = program.command("checkpoint").description("Inspect or migrate session checkpoints");

withConfigOption(
  checkpointCmd
    .command("get")
    .description("Fetch the signed checkpoint for a session and write it to a file or stdout")
    .option("--url <url>", "base url of the node")
    .requiredOption("--session-id <id>", "session id to export")
    .option("--out <file>", "write JSON to this file (defaults to stdout)")
    .option(
      "--checkpoint-token <token>",
      "shared secret for a node that guards its checkpoint export",
    ),
).action(async (options: Record<string, unknown>, command: Command) => {
    const merged = resolveMerged(command, options);
    const url = requireUrl(merged);
    if (typeof options.sessionId !== "string") {
      throw new Error("required option '--session-id <id>' not specified");
    }
    const checkpoint = await fetchCheckpoint(url, options.sessionId, {
      ...(merged.checkpointToken === undefined
        ? {}
        : { token: merged.checkpointToken }),
    });
    if (checkpoint === null) {
      throw new Error(`no checkpoint found for session ${options.sessionId} on ${url}`);
    }
    const json = JSON.stringify(checkpoint, null, 2);
    if (typeof options.out === "string") {
      await writeFile(options.out, json, "utf8");
      process.stderr.write(`checkpoint written to ${options.out}\n`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  },
);

withConfigOption(
  checkpointCmd
    .command("rehydrate")
    .description("POST a checkpoint JSON file to a node so it can continue the session")
    .option("--url <url>", "base url of the target node")
    .requiredOption("--file <path>", "path to a checkpoint JSON file"),
).action(async (options: Record<string, unknown>, command: Command) => {
    const merged = resolveMerged(command, options);
    const url = requireUrl(merged);
    if (typeof options.file !== "string") {
      throw new Error("required option '--file <path>' not specified");
    }
    const raw = await readFile(options.file, "utf8");
    const checkpoint = JSON.parse(raw) as unknown;
    await rehydrate(url, checkpoint as Parameters<typeof rehydrate>[1]);
    process.stderr.write(`rehydrated session onto ${url}\n`);
  },
);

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
).action(async (options: Record<string, unknown>, command: Command) => {
    const merged = resolveMerged(command, options);
    if (options.from === undefined && options.checkpoint === undefined) {
      throw new Error("either --from or --checkpoint is required");
    }
    if (typeof options.to !== "string") {
      throw new Error("required option '--to <url>' not specified");
    }
    if (typeof options.sessionId !== "string") {
      throw new Error("required option '--session-id <id>' not specified");
    }
    if (typeof options.message !== "string") {
      throw new Error("required option '--message <text>' not specified");
    }

    const logger = buildLogger(merged);
    try {
      let checkpoint: Parameters<typeof rehydrate>[1];
      if (typeof options.checkpoint === "string") {
        const raw = await readFile(options.checkpoint, "utf8");
        checkpoint = JSON.parse(raw) as Parameters<typeof rehydrate>[1];
      } else {
        const fetched = await fetchCheckpoint(options.from as string, options.sessionId, {
          ...(merged.checkpointToken === undefined
            ? {}
            : { token: merged.checkpointToken }),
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
        ...(typeof options.from === "string" ? { from: options.from } : {}),
        to: options.to,
        source: typeof options.checkpoint === "string" ? "file" : "peer",
      });
      process.stderr.write(`rehydrated session ${options.sessionId} onto ${options.to}\n`);

      const answer = await chat(
        {
          url: options.to,
          message: options.message,
          sessionId: options.sessionId,
          private: options.private === true,
          requireAttestation: merged.requireAttestation,
          ...(merged.expectNodeId !== undefined
            ? { expectedNodeId: merged.expectNodeId }
            : {}),
          // A continued turn is admitted like any other, so it needs the same
          // credential. Without this, enabling grants broke `failover`
          // outright, with no flag to fix it.
          ...(merged.stateDir !== undefined ? { stateDir: merged.stateDir } : {}),
          ...(merged.grant !== undefined ? { grantPath: merged.grant } : {}),
        },
        logger,
      );
      process.stdout.write(`${answer}\n`);
    } finally {
      await logger.flush();
    }
  });

try {
  await program.parseAsync(process.argv);
} catch (error) {
  process.stderr.write(`mesh-client: ${(error as Error).message}\n`);
  process.exitCode = 1;
}

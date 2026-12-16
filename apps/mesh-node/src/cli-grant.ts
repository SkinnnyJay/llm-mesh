import type { Command } from "commander";
import {
  DEFAULT_GRANT_TTL_SECONDS,
  grantRoot,
  issueGrant,
  resolveGrantTtlSeconds,
} from "./grant.js";

interface IssueFlags {
  rootKey: string;
  subject: string;
  executors: string;
  ttlSeconds?: string;
  checkpointPush: boolean;
}

async function issue(options: IssueFlags): Promise<void> {
  const ttlSeconds = resolveGrantTtlSeconds(options.ttlSeconds);
  const grant = await issueGrant({
    rootKeyPath: options.rootKey,
    subjectPublicKey: options.subject,
    executors: options.executors
      .split(",")
      .map((kind) => kind.trim())
      .filter(Boolean),
    ttlSeconds,
    checkpointPush: options.checkpointPush,
  });
  process.stdout.write(`${JSON.stringify(grant, null, 2)}\n`);
}

export function registerGrantCommands(program: Command): void {
  const grantCommand = program
    .command("grant")
    .description("Mint fleet capability grants offline (ADR 0014)");

  grantCommand
    .command("root")
    .description("Print the fleet root public key to put in each node's --grant-root")
    .requiredOption("--root-key <path>", "root key file; created if absent")
    .action(async (options: { rootKey: string }) => {
      process.stdout.write(`${await grantRoot(options.rootKey)}\n`);
    });

  grantCommand
    .command("issue")
    .description("Sign a scoped, expiring grant for one principal")
    .requiredOption("--root-key <path>", "root key file; created if absent")
    .requiredOption("--subject <publicKeyHex>", "the principal's Ed25519 public key")
    .option(
      "--executors <kinds>",
      'comma-separated executor kinds the principal may reach ("*" excludes tool-executing ones)',
      "*",
    )
    .option(
      "--ttl-seconds <seconds>",
      `grant lifetime (default ${DEFAULT_GRANT_TTL_SECONDS}, or MESH_GRANT_TTL_SECONDS)`,
    )
    .option(
      "--checkpoint-push",
      "allow checkpoint push; read only by nodes with --grant-root and --require-checkpoint-proof",
      false,
    )
    .action(issue);
}

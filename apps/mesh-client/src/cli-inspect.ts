import { MS_PER_MINUTE } from "@mesh/domain";
import type { Command } from "commander";
import { fetchAndVerifyAttestation, formatAttestation } from "./attest.js";
import { type CliContext, requireUrl, withConfigOption } from "./cli-context.js";
import { PONG_RESPONSE, ping, pingDetailed } from "./ping.js";
import { fetchNodeProfile, formatNodeProfile } from "./profile.js";

async function runPing(
  settings: CliContext,
  options: Record<string, unknown>,
  command: Command,
): Promise<void> {
  const merged = settings.resolveMerged(command, options);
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
}

async function runProfile(
  settings: CliContext,
  options: Record<string, unknown>,
  command: Command,
): Promise<void> {
  const merged = settings.resolveMerged(command, options);
  const url = requireUrl(merged);
  const profile = await fetchNodeProfile(url);
  process.stdout.write(
    options.json === true ? `${JSON.stringify(profile)}\n` : `${formatNodeProfile(profile)}\n`,
  );
}

function parseMaxAge(raw: unknown): number {
  const maxAgeMs = typeof raw === "string" ? Number(raw) : MS_PER_MINUTE;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw new Error("option '--max-age-ms <n>' must be a positive number");
  }
  return maxAgeMs;
}

async function runAttest(
  settings: CliContext,
  options: Record<string, unknown>,
  command: Command,
): Promise<void> {
  const merged = settings.resolveMerged(command, options);
  const url = requireUrl(merged);
  const maxAgeMs = parseMaxAge(options.maxAgeMs);
  const evidence = await fetchAndVerifyAttestation(url, {
    maxAgeMs,
    advisory: options.advisory === true,
    ...(typeof options.challenge === "string" ? { challenge: options.challenge } : {}),
    ...(merged.expectNodeId !== undefined ? { expectedNodeId: merged.expectNodeId } : {}),
  });
  process.stdout.write(
    options.json === true ? `${JSON.stringify(evidence)}\n` : `${formatAttestation(evidence)}\n`,
  );
}

export function registerPingCommand(program: Command, context: CliContext): void {
  withConfigOption(
    program
      .command("ping")
      .description("Send a signed PING! and expect PONG!")
      .option("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
      .option("--json", "print detailed result as JSON including rttMs and nodeId"),
  ).action((options: Record<string, unknown>, command: Command) =>
    runPing(context, options, command),
  );
}

export function registerInspectionCommands(program: Command, context: CliContext): void {
  withConfigOption(
    program
      .command("profile")
      .description("Fetch and verify a node's signed public profile")
      .option("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
      .option("--json", "print the verified profile as JSON"),
  ).action((options: Record<string, unknown>, command: Command) =>
    runProfile(context, options, command),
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
  ).action((options: Record<string, unknown>, command: Command) =>
    runAttest(context, options, command),
  );
}

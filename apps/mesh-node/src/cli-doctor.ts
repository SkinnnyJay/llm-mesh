import type { Command } from "commander";
import { collectPeer } from "./cli-flags.js";
import { type DoctorOptions, runDoctor } from "./doctor.js";
import { doctorEnvDefaults } from "./env.js";
import {
  loadMeshNodeFileConfig,
  mergeNodeConfig,
  NODE_BUILTINS,
  presentNodeEnvOverrides,
} from "./file-config.js";

interface DoctorFlags {
  dataDir: string;
  url?: string;
  requireManifest?: string;
  dist?: string;
  allowedIssuer: string[];
  grantRoot: string[];
  grantFile?: string;
  requireAttestation: boolean;
  checkCliAgent: boolean;
  cliAgentBinary?: string;
  maxConnections?: string;
}

async function toDoctorOptions(options: DoctorFlags): Promise<DoctorOptions> {
  const loaded = await loadMeshNodeFileConfig({});
  const merged = mergeNodeConfig({
    builtIns: NODE_BUILTINS,
    fromFile: loaded.value,
    fromEnvPresent: presentNodeEnvOverrides(process.env),
    // No Command handle in this action, so CLI sources cannot be consulted.
    // `--grant-root` is applied on top explicitly below instead.
    fromCli: {},
  });
  const trustedGrantRoots =
    options.grantRoot.length > 0 ? options.grantRoot : merged.trustedGrantRoots;

  return {
    dataDir: options.dataDir,
    url: options.url,
    requireManifest: options.requireManifest,
    dist: options.dist,
    allowedIssuers: options.allowedIssuer,
    trustedGrantRoots,
    ...(options.grantFile !== undefined ? { grantFile: options.grantFile } : {}),
    requireCheckpointProof: merged.requireCheckpointProof,
    requireAttestation: options.requireAttestation,
    checkCliAgent: options.checkCliAgent,
    maxConnections: options.maxConnections ?? merged.maxConnections,
    libp2p: merged.transport !== "http",
    ...(options.cliAgentBinary !== undefined ? { cliAgentBinary: options.cliAgentBinary } : {}),
  };
}

async function doctor(options: DoctorFlags): Promise<void> {
  if (options.dist !== undefined && options.requireManifest === undefined) {
    process.stderr.write("mesh-node doctor: --dist requires --require-manifest\n");
    process.exitCode = 1;
    return;
  }
  const result = await runDoctor(await toDoctorOptions(options));
  for (const line of result.lines) {
    process.stdout.write(`${line}\n`);
  }
  if (!result.ok) {
    process.exitCode = 1;
  }
}

export function registerDoctorCommand(program: Command): void {
  const env = doctorEnvDefaults();
  program
    .command("doctor")
    .description("Check node mesh-readiness; exits non-zero if any check fails")
    .requiredOption("--data-dir <path>", "directory for node state")
    .option("--url <baseUrl>", "base URL of a running node to health-check")
    .option("--require-manifest <path>", "path to a signed release manifest JSON to verify")
    .option(
      "--dist <path>",
      "dist file to hash-check against the manifest's distSha256 (requires --require-manifest)",
    )
    .option(
      "--allowed-issuer <nodeId>",
      "checkpoint issuers this node is started with (repeatable)",
      collectPeer,
      env.allowedIssuers,
    )
    .option(
      "--grant-root <publicKeyHex>",
      "fleet roots this node would trust (repeatable); reports whether grants are enforced",
      collectPeer,
      env.grantRoots,
    )
    .option(
      "--grant-file <path>",
      "check a grant file against this node's trusted roots (expiry, signature, scope)",
    )
    .option(
      "--require-attestation",
      "fail unless this node can issue and verify software attestation evidence",
      false,
    )
    .option(
      "--check-cli-agent",
      "require the cli-agent binary on PATH (acpx by default); fails doctor if missing",
      false,
    )
    .option("--cli-agent-binary <path>", "binary probed by --check-cli-agent (default: acpx)")
    .option(
      "--max-connections <count>",
      "the node's connection cap, checked against this host's open-file limit (default: from env and config)",
    )
    .action(doctor);
}

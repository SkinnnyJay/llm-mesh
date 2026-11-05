#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import os from "node:os";
import { Command } from "commander";
import { createMdnsDiscovery } from "@mesh/discovery-mdns";
import { createLogger, resolveLoggerOptions } from "@mesh/logging";
import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";
import { runDoctor } from "./doctor.js";
import {
  DEFAULT_GRANT_TTL_SECONDS,
  grantRoot,
  issueGrant,
  resolveGrantTtlSeconds,
} from "./grant.js";
import { collectPeer, defineStartCommand } from "./cli-flags.js";
import { doctorEnvDefaults, loadMeshEnv } from "./env.js";
import {
  NODE_BUILTINS,
  loadMeshNodeFileConfig,
  mergeNodeConfig,
  pickNodeCliOverrides,
  presentNodeEnvOverrides,
} from "./file-config.js";
import { startNode, type RunningNode } from "./start.js";
import { readAdminEnv } from "./admin-config.js";
import { createPriceCache, startAdminConsole, type AdminConsole } from "./admin-console.js";
import { describeConfig, meshVersion } from "./admin-report.js";
import { bootstrapOtel } from "./otel.js";

loadMeshEnv();
bootstrapOtel();
const env = doctorEnvDefaults();

const program = new Command();

program.name("mesh-node").description("Run a local mesh node");

defineStartCommand(program)
  .action(async (options: Record<string, unknown>, command: Command) => {
      const loaded = await loadMeshNodeFileConfig(
        typeof options.config === "string" ? { configPath: options.config } : {},
      );
      if (loaded.path !== undefined) {
        process.stdout.write(`using config ${loaded.path}\n`);
      }
      const fromEnv = presentNodeEnvOverrides(process.env);
      const fromCli = pickNodeCliOverrides(
        (name) => command.getOptionValueSource(name),
        options,
      );
      const merged = mergeNodeConfig({
        builtIns: NODE_BUILTINS,
        fromFile: loaded.value,
        fromEnvPresent: fromEnv,
        fromCli,
      });
      const logger = createLogger(
        resolveLoggerOptions(
          {
            logDir: merged.logDir,
            logName: merged.logName,
            logLevel: merged.logLevel,
          },
          "mesh-node",
        ),
      );
      // Read before the node starts, so a bad MESH_ADMIN_* fails fast.
      const adminConfig = readAdminEnv(process.env);
      const prices = createPriceCache();
      const version = await meshVersion();
      const node = await startNode({
        logger,
        version,
        // The console names this node after its machine; agents it creates
        // carry the names given to them.
        agentName: hostAgentName(),
        prices: prices.get,
        configReport: describeConfig({ merged, fromCli, fromEnv, fromFile: loaded.value ?? {} }),
        ...(adminConfig === null ? {} : { retention: adminConfig.retention }),
        host: merged.host,
        port: Number(merged.port),
        maxConcurrentPerSender: Number(merged.maxConcurrentPerSender),
        maxRequestsPerMinutePerSender: Number(merged.maxRequestsPerMinutePerSender),
        maxConnectionsPerAddress: Number(merged.maxConnectionsPerAddress),
        maxConnections: Number(merged.maxConnections),
        insecure: merged.insecure,
        ...(merged.tlsCert !== undefined ? { tlsCertPath: merged.tlsCert } : {}),
        ...(merged.tlsKey !== undefined ? { tlsKeyPath: merged.tlsKey } : {}),
        dataDir: merged.dataDir,
        executor: merged.executor,
        ollamaUrl: merged.ollamaUrl,
        model: merged.model,
        allowCliAgentPublic: merged.allowCliAgentPublic,
        ...(merged.cliAgentBinary !== undefined ? { cliAgentBinary: merged.cliAgentBinary } : {}),
        ...(merged.cliAgentAgent !== undefined ? { cliAgentAgent: merged.cliAgentAgent } : {}),
        ...(merged.cliAgentWorkspaceRoot !== undefined ? { cliAgentWorkspaceRoot: merged.cliAgentWorkspaceRoot } : {}),
        ...(merged.cliAgentAllowedEnv !== undefined && merged.cliAgentAllowedEnv.length > 0
          ? { cliAgentAllowedEnv: merged.cliAgentAllowedEnv }
          : {}),
        ...(merged.cliAgentTimeoutSeconds !== undefined
          ? { cliAgentTimeoutSeconds: Number(merged.cliAgentTimeoutSeconds) }
          : {}),
        peers: merged.peers,
        transport: merged.transport,
        libp2pPort: Number(merged.libp2pPort),
        announceAddresses: merged.announceAddresses,
        relay: merged.relay,
        relayServer: merged.relayServer,
        relayPeers: merged.relayPeers,
        ...(merged.relayDataLimitBytes === undefined
          ? {}
          : { relayDataLimitBytes: Number(merged.relayDataLimitBytes) }),
        ...(merged.relayDurationLimitMs === undefined
          ? {}
          : { relayDurationLimitMs: Number(merged.relayDurationLimitMs) }),
        ...(merged.relayMaxReservations === undefined
          ? {}
          : { relayMaxReservations: Number(merged.relayMaxReservations) }),
        autoNat: merged.autoNat,
        dcutr: merged.dcutr,
        gossip: merged.gossip,
        dht: merged.dht,
        bootstrapPeers: merged.bootstrapPeers,
        allowedPeers: merged.allowedPeers,
        allowedCheckpointIssuers: merged.allowedIssuers,
        trustedGrantRoots: merged.trustedGrantRoots,
        deniedSenders: merged.deniedSenders,
        trustedProxies: merged.trustedProxies,
        requireCheckpointProof: merged.requireCheckpointProof,
        ...(merged.grant === undefined ? {} : { grant: merged.grant }),
        requireAllowedIssuers: merged.requireAllowedIssuers,
        allowOpenRehydrate: merged.allowOpenRehydrate,
        ...(merged.checkpointToken === undefined
          ? {}
          : { checkpointToken: merged.checkpointToken }),
        allowOpenCheckpoints: merged.allowOpenCheckpoints,
        mdns: merged.mdns,
        ...(merged.mdnsHost === undefined ? {} : { mdnsHost: merged.mdnsHost }),
        mdnsPeers: merged.mdnsPeers,
        mdnsPeersTimeoutMs: merged.mdnsPeersTimeoutMs,
        nostrRelays: merged.nostrRelays,
        nostr: merged.nostr,
        nostrPeers: merged.nostrPeers,
        nostrPeersTimeoutMs: merged.nostrPeersTimeoutMs,
        nostrAnnouncers: merged.nostrAnnouncers,
      });
      process.stdout.write(`listening ${node.baseUrl}\n`);
      // Every libp2p address, so an operator who reserved a relay slot can see
      // the relayed address peers should dial.
      for (const address of node.libp2pUrls ?? []) {
        if (address !== node.baseUrl) {
          process.stdout.write(`listening ${address}\n`);
        }
      }
      if (merged.mdns) {
        process.stdout.write(
          `mDNS advertised on _mesh-node._tcp (${merged.mdnsHost ?? merged.host}:${new URL(node.baseUrl).port})\n`,
        );
      }
      if (merged.nostr) {
        const accepted = node.nostrRelaysAccepted ?? [];
        process.stdout.write(
          `nostr announced on ${accepted.length}/${merged.nostrRelays.length} relay(s)${
            accepted.length > 0 ? `: ${accepted.join(", ")}` : " — no relay accepted it"
          }\n`,
        );
      }
      let admin: AdminConsole | null = null;
      if (adminConfig !== null) {
        try {
          admin = await startAdminConsole({
            config: adminConfig,
            host: node,
            dataDir: merged.dataDir,
            prices,
            logger,
            ...(merged.tlsCert !== undefined && merged.tlsKey !== undefined
              ? { tls: { cert: await readFile(merged.tlsCert), key: await readFile(merged.tlsKey) } }
              : {}),
            startChild: startNode,
            childDefaults: {
              ollamaUrl: merged.ollamaUrl,
              model: merged.model,
              version,
              retention: adminConfig.retention,
              prices: prices.get,
            },
          });
        } catch (error) {
          await node.stop();
          throw error;
        }
        process.stdout.write(`admin console ${admin.baseUrl}\n`);
      }
      installShutdownHandlers(node, admin);
    });

program
  .command("discover")
  .description("Browse for mesh nodes advertised via mDNS on the local network")
  .option("--timeout <ms>", "how long to listen for peers (milliseconds)", "2000")
  .action(async (options: { timeout: string }) => {
    const timeoutMs = Number(options.timeout);
    // setTimeout treats NaN as 0, so an unparseable --timeout would abort the
    // browse on the first tick and report "no mesh nodes found" — the same
    // answer a healthy empty network gives.
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error(`--timeout must be a positive integer of milliseconds, got "${options.timeout}"`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const discovery = createMdnsDiscovery({ nodeId: "discover-cli", port: 0 });
    let found = 0;
    try {
      for await (const peer of discovery.browse(controller.signal)) {
        const nodeLabel = peer.nodeId !== undefined ? ` nodeId=${peer.nodeId}` : "";
        process.stdout.write(`peer${nodeLabel} baseUrl=${peer.baseUrl}\n`);
        found++;
      }
    } finally {
      clearTimeout(timer);
      await discovery.close();
    }
    if (found === 0) {
      process.stdout.write("no mesh nodes found\n");
    }
  });

program
  .command("doctor")
  .description("Check node mesh-readiness; exits non-zero if any check fails")
  .requiredOption("--data-dir <path>", "directory for node state")
  .option("--url <baseUrl>", "base URL of a running node to health-check")
  .option("--require-manifest <path>", "path to a signed release manifest JSON to verify")
  .option("--dist <path>", "dist file to hash-check against the manifest's distSha256 (requires --require-manifest)")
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
  .option("--require-attestation", "fail unless this node can issue and verify software attestation evidence", false)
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
  .action(async (options: {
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
  }) => {
    if (options.dist !== undefined && options.requireManifest === undefined) {
      process.stderr.write("mesh-node doctor: --dist requires --require-manifest\n");
      process.exitCode = 1;
      return;
    }
    // Reads the config file too, not just env and flags. Reporting "grants are
    // not enforced" for a node whose mesh-node.yaml trusts a root would be
    // worse than saying nothing: it is a wrong answer to the one question this
    // check exists to answer.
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

    const result = await runDoctor({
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
      // Raw, so doctor can report a bad value instead of crashing on it.
      maxConnections: options.maxConnections ?? merged.maxConnections,
      libp2p: merged.transport !== "http",
      ...(options.cliAgentBinary !== undefined
        ? { cliAgentBinary: options.cliAgentBinary }
        : {}),
    });
    for (const line of result.lines) {
      process.stdout.write(`${line}\n`);
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
  });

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
    "comma-separated executor kinds the principal may reach (\"*\" excludes tool-executing ones)",
    "*",
  )
  .option(
    "--ttl-seconds <seconds>",
    `grant lifetime (default ${DEFAULT_GRANT_TTL_SECONDS}, or MESH_GRANT_TTL_SECONDS)`,
  )
  .option("--checkpoint-push", "reserved; recorded in the grant but not yet read", false)
  .action(async (options: {
    rootKey: string;
    subject: string;
    executors: string;
    ttlSeconds?: string;
    checkpointPush: boolean;
  }) => {
    const ttlSeconds = resolveGrantTtlSeconds(options.ttlSeconds);
    const grant = await issueGrant({
      rootKeyPath: options.rootKey,
      subjectPublicKey: options.subject,
      executors: options.executors.split(",").map((kind) => kind.trim()).filter(Boolean),
      ttlSeconds,
      checkpointPush: options.checkpointPush,
    });
    process.stdout.write(`${JSON.stringify(grant, null, 2)}\n`);
  });

program
  .command("stats")
  .description("Fetch runtime stats from a running mesh node")
  .requiredOption("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
  .option("--json", "print raw JSON")
  .action(async (options: { url: string; json?: boolean }) => {
    const res = await fetchWithTimeout(`${options.url}/v1/stats`);
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`stats fetch failed with HTTP ${res.status} from ${options.url}`);
    }
    const stats = await readJsonWithLimit(res) as Record<string, unknown>;
    if (options.json) {
      process.stdout.write(`${JSON.stringify(stats)}\n`);
    } else {
      const startedAt =
        typeof stats.startedAtMs === "number"
          ? new Date(stats.startedAtMs).toISOString()
          : String(stats.startedAtMs);
      process.stdout.write(`nodeId:      ${stats.nodeId}\n`);
      process.stdout.write(`startedAt:   ${startedAt}\n`);
      process.stdout.write(`baseUrl:     ${stats.baseUrl}\n`);
      process.stdout.write(`sessions:    ${stats.sessionCount}\n`);
      process.stdout.write(`peers:       ${stats.peerCount}\n`);
      process.stdout.write(`transport:   ${stats.transport}\n`);
    }
  });

program
  .command("inspector")
  .description("Start the read-only mesh-inspector against a node")
  .requiredOption("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
  .option("--port <port>", "inspector listen port", "8799")
  .action(async (options: { url: string; port: string }) => {
    const { spawn } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const path = await import("node:path");
    const inspectorCli = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../mesh-inspector/dist/cli.js",
    );
    const child = spawn(
      process.execPath,
      [inspectorCli, "--url", options.url, "--port", options.port],
      { stdio: "inherit" },
    );
    const code: number = await new Promise((resolve) => {
      child.once("exit", (exitCode) => resolve(exitCode ?? 1));
      child.once("error", () => resolve(1));
    });
    if (code !== 0) process.exitCode = code;
  });

function hostAgentName(): string {
  return os.hostname().replace(/\.local$/, "").slice(0, 64) || "this node";
}

function installShutdownHandlers(node: RunningNode, admin: AdminConsole | null): void {
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      await admin?.close();
      await node.stop();
    })().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

try {
  await program.parseAsync(process.argv);
} catch (error) {
  process.stderr.write(`mesh-node: ${(error as Error).message}\n`);
  process.exitCode = 1;
}

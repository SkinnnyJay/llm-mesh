#!/usr/bin/env node
import { Command } from "commander";
import { createMdnsDiscovery } from "@mesh/discovery-mdns";
import { createLogger, resolveLoggerOptions } from "@mesh/logging";
import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";
import { runDoctor } from "./doctor.js";
import { doctorEnvDefaults, loadMeshEnv } from "./env.js";
import {
  NODE_BUILTINS,
  loadMeshNodeFileConfig,
  mergeNodeConfig,
  pickNodeCliOverrides,
  presentNodeEnvOverrides,
} from "./file-config.js";
import { startNode, type RunningNode } from "./start.js";
import { bootstrapOtel } from "./otel.js";

loadMeshEnv();
bootstrapOtel();
const env = doctorEnvDefaults();

const program = new Command();

program.name("mesh-node").description("Run a local mesh node");

program
  .command("start")
  .description("Start an HTTP mesh node with SQLite sessions")
  .option("--config <path>", "YAML config file (default: ./mesh-node.yaml or .yml if present)")
  .option("--host <host>", "bind address", "127.0.0.1")
  .option("--port <port>", "bind port (0 picks a free port)", "8787")
  .option("--data-dir <path>", "directory for node state", "./.mesh-data")
  .option("--executor <name>", "executor to run: fake, ollama, or cli-agent", "fake")
  .option("--ollama-url <url>", "base url of the Ollama daemon", "http://127.0.0.1:11434")
  .option("--model <name>", "model name for the ollama executor", "llama3.2")
  .option(
    "--allow-cli-agent-public",
    "allow requests whose sender is not this node's identity to use cli-agent (required for mesh-client; also required for non-loopback binds)",
    false,
  )
  .option("--cli-agent-binary <path>", "binary to spawn for the cli-agent executor (default: acpx)")
  .option(
    "--cli-agent-agent <name>",
    "ACPX agent: claude, codex, or cursor (alias: cursor-agent; default: claude)",
  )
  .option(
    "--cli-agent-workspace-root <path>",
    "immovable working directory for the cli-agent subprocess (default: --data-dir)",
  )
  .option(
    "--cli-agent-allowed-env <name>",
    "extra env var name to forward to the cli-agent subprocess (repeatable; auth defaults are per-agent)",
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option(
    "--cli-agent-timeout-seconds <n>",
    "ACPX --timeout seconds (default: 120; 0 omits the flag)",
  )
  .option("--peer <url>", "owned peer node to forward work to (repeatable)", collectPeer, [])
  .option(
    "--public-peer <url>",
    "public peer node; never receives private work (repeatable)",
    collectPeer,
    [],
  )
  .option("--transport <kind>", "listeners to bind: http, libp2p, or both", "http")
  .option("--libp2p-port <port>", "tcp port for the libp2p listener (0 picks a free port)", "0")
  .option(
    "--announce <multiaddr>",
    "address peers should dial instead of the bound one, e.g. behind a port mapping (repeatable; needs --libp2p-port)",
    collectPeer,
    [],
  )
  .option("--relay", "dial peers through circuit-relay v2 relays (libp2p only)", false)
  .option("--relay-server", "relay other nodes' traffic through this one (libp2p only)", false)
  .option(
    "--relay-peer <multiaddr>",
    "reserve a slot on this relay so peers can reach you through it (repeatable; needs --relay)",
    collectPeer,
    [],
  )
  .option(
    "--relay-data-limit-bytes <n>",
    "max bytes per relayed connection when --relay-server is on (default: libp2p 128 KiB)",
  )
  .option(
    "--relay-duration-limit-ms <n>",
    "max duration (ms) per relayed connection when --relay-server is on (default: libp2p 2 min)",
  )
  .option(
    "--relay-max-reservations <n>",
    "max concurrent relay reservations when --relay-server is on (default: libp2p 15)",
  )
  .option(
    "--autonat",
    "learn whether this node is publicly reachable by having peers dial it back (libp2p only)",
    false,
  )
  .option(
    "--dcutr",
    "hole-punch a relayed connection into a direct one; pair with --relay (libp2p only)",
    false,
  )
  .option(
    "--gossip",
    "publish/subscribe signed capability records over GossipSub (libp2p only)",
    false,
  )
  .option(
    "--dht",
    "find peers you were never configured with via Kademlia peer routing (libp2p only)",
    false,
  )
  .option(
    "--bootstrap <multiaddr>",
    "seed the DHT routing table from this peer (repeatable; defaults to the libp2p --peer addresses)",
    collectPeer,
    [],
  )
  .option(
    "--allowed-peer <multiaddr-or-peerId>",
    "only dial/accept these libp2p peers (repeatable; libp2p only)",
    collectPeer,
    [],
  )
  .option(
    "--allowed-issuer <nodeId>",
    "only accept checkpoints from these node ids (repeatable)",
    collectPeer,
    [],
  )
  .option(
    "--require-allowed-issuers",
    "refuse to start unless --allowed-issuer is set",
    false,
  )
  .option(
    "--allow-open-rehydrate",
    "bind beyond loopback while accepting checkpoints from any signer (dangerous)",
    false,
  )
  .option(
    "--checkpoint-token <token>",
    "shared secret required to export a session checkpoint, and presented to peers",
  )
  .option(
    "--allow-open-checkpoints",
    "serve session checkpoints to anyone while bound beyond loopback (dangerous)",
    false,
  )
  .option("--insecure", "allow non-loopback cleartext bind (dev only)", false)
  .option("--tls-cert <path>", "path to TLS certificate file (PEM); enables HTTPS")
  .option("--tls-key <path>", "path to TLS private key file (PEM); must be paired with --tls-cert")
  .option("--mdns", "advertise this node via mDNS after binding (supplemental; --peer still works without mDNS)", false)
  .option("--mdns-host <ip>", "LAN interface IP to advertise via mDNS (default: listen host; 127.0.0.1 is loopback-only)")
  .option("--mdns-peers", "browse mDNS once after binding and add what it finds as public peers (never receive private work)", false)
  .option("--mdns-peers-timeout <ms>", "how long the post-bind mDNS browse listens", "1500")
  .option(
    "--nostr-relay <url>",
    "nostr relay to announce on and read from (repeatable; no default set)",
    collectPeer,
    [],
  )
  .option("--nostr", "publish a signed announcement to --nostr-relay after binding (optional; --peer still works without it)", false)
  .option("--nostr-peers", "read --nostr-relay once after binding and add verified announcements as public peers (never receive private work)", false)
  .option("--nostr-peers-timeout <ms>", "how long the post-bind relay read waits", "3000")
  .option(
    "--log-dir <path>",
    "append markdown logs to <path>/<log-name>.md (off unless set)",
  )
  .option("--log-name <name>", "log file stem; one file per process")
  .option("--log-level <level>", "error, warn, info, or debug")
  .action(async (options: Record<string, unknown>, command: Command) => {
      const loaded = await loadMeshNodeFileConfig(
        typeof options.config === "string" ? { configPath: options.config } : {},
      );
      if (loaded.path !== undefined) {
        process.stdout.write(`using config ${loaded.path}\n`);
      }
      const merged = mergeNodeConfig({
        builtIns: NODE_BUILTINS,
        fromFile: loaded.value,
        fromEnvPresent: presentNodeEnvOverrides(process.env),
        fromCli: pickNodeCliOverrides(
          (name) => command.getOptionValueSource(name),
          options,
        ),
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
      const node = await startNode({
        logger,
        host: merged.host,
        port: Number(merged.port),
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
      installShutdownHandlers(node);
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
  .option("--require-attestation", "fail unless this node can issue and verify software attestation evidence", false)
  .option(
    "--check-cli-agent",
    "require the cli-agent binary on PATH (acpx by default); fails doctor if missing",
    false,
  )
  .option("--cli-agent-binary <path>", "binary probed by --check-cli-agent (default: acpx)")
  .action(async (options: {
    dataDir: string;
    url?: string;
    requireManifest?: string;
    dist?: string;
    allowedIssuer: string[];
    requireAttestation: boolean;
    checkCliAgent: boolean;
    cliAgentBinary?: string;
  }) => {
    if (options.dist !== undefined && options.requireManifest === undefined) {
      process.stderr.write("mesh-node doctor: --dist requires --require-manifest\n");
      process.exitCode = 1;
      return;
    }
    const result = await runDoctor({
      dataDir: options.dataDir,
      url: options.url,
      requireManifest: options.requireManifest,
      dist: options.dist,
      allowedIssuers: options.allowedIssuer,
      requireAttestation: options.requireAttestation,
      checkCliAgent: options.checkCliAgent,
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

function collectPeer(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function installShutdownHandlers(node: RunningNode): void {
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void node.stop().then(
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

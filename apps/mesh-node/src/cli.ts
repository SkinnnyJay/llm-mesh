#!/usr/bin/env node
import { Command } from "commander";
import { createMdnsDiscovery } from "@mesh/discovery-mdns";
import { createLogger, resolveLoggerOptions } from "@mesh/logging";
import { runDoctor } from "./doctor.js";
import { loadMeshEnv, nodeEnvDefaults } from "./env.js";
import { startNode, type RunningNode } from "./start.js";

loadMeshEnv();
const env = nodeEnvDefaults();

const program = new Command();

program.name("mesh-node").description("Run a local mesh node");

program
  .command("start")
  .description("Start an HTTP mesh node with SQLite sessions")
  .option("--host <host>", "bind address", env.host)
  .option("--port <port>", "bind port (0 picks a free port)", env.port)
  .option("--data-dir <path>", "directory for node state", env.dataDir)
  .option("--executor <name>", "executor to run: fake or ollama", "fake")
  .option("--ollama-url <url>", "base url of the Ollama daemon", env.ollamaUrl)
  .option("--model <name>", "model name for the ollama executor", env.ollamaModel)
  .option("--peer <url>", "owned peer node to forward work to (repeatable)", collectPeer, [])
  .option(
    "--public-peer <url>",
    "public peer node; never receives private work (repeatable)",
    collectPeer,
    [],
  )
  .option("--transport <kind>", "listeners to bind: http, libp2p, or both", "http")
  .option("--relay", "dial peers through circuit-relay v2 relays (libp2p only)", false)
  .option("--relay-server", "relay other nodes' traffic through this one (libp2p only)", false)
  .option(
    "--autonat",
    "learn whether this node is publicly reachable by having peers dial it back (libp2p only)",
    env.autoNat,
  )
  .option(
    "--dcutr",
    "hole-punch a relayed connection into a direct one; pair with --relay (libp2p only)",
    env.dcutr,
  )
  .option(
    "--gossip",
    "publish/subscribe signed capability records over GossipSub (libp2p only)",
    false,
  )
  .option(
    "--dht",
    "find peers you were never configured with via Kademlia peer routing (libp2p only)",
    env.dht,
  )
  .option(
    "--bootstrap <multiaddr>",
    "seed the DHT routing table from this peer (repeatable; defaults to the libp2p --peer addresses)",
    collectPeer,
    env.bootstrapPeers,
  )
  .option(
    "--allowed-peer <multiaddr-or-peerId>",
    "only dial/accept these libp2p peers (repeatable; libp2p only)",
    collectPeer,
    env.allowedPeers,
  )
  .option(
    "--allowed-issuer <nodeId>",
    "only accept checkpoints from these node ids (repeatable)",
    collectPeer,
    env.allowedIssuers,
  )
  .option(
    "--require-allowed-issuers",
    "refuse to start unless --allowed-issuer is set",
    env.requireAllowedIssuers,
  )
  .option(
    "--allow-open-rehydrate",
    "bind beyond loopback while accepting checkpoints from any signer (dangerous)",
    false,
  )
  .option(
    "--checkpoint-token <token>",
    "shared secret required to export a session checkpoint, and presented to peers",
    env.checkpointToken,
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
    env.nostrRelays,
  )
  .option("--nostr", "publish a signed announcement to --nostr-relay after binding (optional; --peer still works without it)", false)
  .option("--nostr-peers", "read --nostr-relay once after binding and add verified announcements as public peers (never receive private work)", false)
  .option("--nostr-peers-timeout <ms>", "how long the post-bind relay read waits", "3000")
  .option(
    "--log-dir <path>",
    "append markdown logs to <path>/<log-name>.md (off unless set)",
    env.logDir,
  )
  .option("--log-name <name>", "log file stem; one file per process", env.logName)
  .option("--log-level <level>", "error, warn, info, or debug", env.logLevel)
  .action(
    async (options: {
      host: string;
      port: string;
      dataDir: string;
      executor: string;
      ollamaUrl: string;
      model?: string;
      peer: string[];
      publicPeer: string[];
      transport: string;
      relay: boolean;
      relayServer: boolean;
      autonat: boolean;
      dcutr: boolean;
      gossip: boolean;
      dht: boolean;
      bootstrap: string[];
      allowedPeer: string[];
      allowedIssuer: string[];
      requireAllowedIssuers: boolean;
      allowOpenRehydrate: boolean;
      checkpointToken?: string;
      allowOpenCheckpoints: boolean;
      insecure: boolean;
      tlsCert?: string;
      tlsKey?: string;
      mdns: boolean;
      mdnsHost?: string;
      mdnsPeers: boolean;
      mdnsPeersTimeout: string;
      nostrRelay: string[];
      nostr: boolean;
      nostrPeers: boolean;
      nostrPeersTimeout: string;
      logDir?: string;
      logName?: string;
      logLevel?: string;
    }) => {
      const logger = createLogger(
        resolveLoggerOptions(
          {
            logDir: options.logDir,
            logName: options.logName,
            logLevel: options.logLevel,
          },
          "mesh-node",
        ),
      );
      const node = await startNode({
        logger,
        host: options.host,
        port: Number(options.port),
        insecure: options.insecure,
        ...(options.tlsCert !== undefined ? { tlsCertPath: options.tlsCert } : {}),
        ...(options.tlsKey !== undefined ? { tlsKeyPath: options.tlsKey } : {}),
        dataDir: options.dataDir,
        executor: options.executor as "fake" | "ollama",
        ollamaUrl: options.ollamaUrl,
        ...(options.model === undefined ? {} : { model: options.model }),
        // Owned peers come first, so private work prefers them.
        peers: [
          ...options.peer.map((baseUrl) => ({ baseUrl, trustProfile: "owned" as const })),
          ...options.publicPeer.map((baseUrl) => ({
            baseUrl,
            trustProfile: "public" as const,
          })),
        ],
        transport: options.transport as "http" | "libp2p" | "both",
        relay: options.relay,
        relayServer: options.relayServer,
        autoNat: options.autonat,
        dcutr: options.dcutr,
        gossip: options.gossip,
        dht: options.dht,
        bootstrapPeers: options.bootstrap,
        allowedPeers: options.allowedPeer,
        allowedCheckpointIssuers: options.allowedIssuer,
        requireAllowedIssuers: options.requireAllowedIssuers,
        allowOpenRehydrate: options.allowOpenRehydrate,
        ...(options.checkpointToken === undefined
          ? {}
          : { checkpointToken: options.checkpointToken }),
        allowOpenCheckpoints: options.allowOpenCheckpoints,
        mdns: options.mdns,
        ...(options.mdnsHost === undefined ? {} : { mdnsHost: options.mdnsHost }),
        mdnsPeers: options.mdnsPeers,
        mdnsPeersTimeoutMs: Number(options.mdnsPeersTimeout),
        nostrRelays: options.nostrRelay,
        nostr: options.nostr,
        nostrPeers: options.nostrPeers,
        nostrPeersTimeoutMs: Number(options.nostrPeersTimeout),
      });
      process.stdout.write(`listening ${node.baseUrl}\n`);
      if (node.libp2pUrl !== undefined && node.libp2pUrl !== node.baseUrl) {
        process.stdout.write(`listening ${node.libp2pUrl}\n`);
      }
      if (options.mdns) {
        process.stdout.write(`mDNS advertised on _mesh-node._tcp (${options.mdnsHost ?? options.host}:${new URL(node.baseUrl).port})\n`);
      }
      if (options.nostr) {
        const accepted = node.nostrRelaysAccepted ?? [];
        process.stdout.write(
          `nostr announced on ${accepted.length}/${options.nostrRelay.length} relay(s)${
            accepted.length > 0 ? `: ${accepted.join(", ")}` : " — no relay accepted it"
          }\n`,
        );
      }
      installShutdownHandlers(node);
    },
  );

program
  .command("discover")
  .description("Browse for mesh nodes advertised via mDNS on the local network")
  .option("--timeout <ms>", "how long to listen for peers (milliseconds)", "2000")
  .action(async (options: { timeout: string }) => {
    const timeoutMs = Number(options.timeout);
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
  .action(async (options: { dataDir: string; url?: string; requireManifest?: string; dist?: string; allowedIssuer: string[]; requireAttestation: boolean }) => {
    if (options.dist !== undefined && options.requireManifest === undefined) {
      process.stderr.write("mesh-node doctor: --dist requires --require-manifest\n");
      process.exitCode = 1;
      return;
    }
    const result = await runDoctor({ dataDir: options.dataDir, url: options.url, requireManifest: options.requireManifest, dist: options.dist, allowedIssuers: options.allowedIssuer, requireAttestation: options.requireAttestation });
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
    const res = await fetch(`${options.url}/v1/stats`);
    if (!res.ok) {
      throw new Error(`stats fetch failed with HTTP ${res.status} from ${options.url}`);
    }
    const stats = await res.json() as Record<string, unknown>;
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

function collectPeer(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function installShutdownHandlers(node: RunningNode): void {
  const shutdown = (): void => {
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

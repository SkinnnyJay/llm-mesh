import type { Command } from "commander";
import { DEFAULT_OLLAMA_MODEL, DEFAULT_OLLAMA_URL, LOOPBACK_HOST } from "./defaults.js";

/** Commander reducer for repeatable flags: append rather than overwrite. */
export function collectPeer(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function addBasicFlags(command: Command): void {
  command
    .option("--config <path>", "YAML config file (default: ./mesh-node.yaml or .yml if present)")
    .option("--host <host>", "bind address", LOOPBACK_HOST)
    .option("--port <port>", "bind port (0 picks a free port)", "8787")
    .option("--data-dir <path>", "directory for node state", "./.mesh-data")
    .option(
      "--executor <name>",
      "executor to run: fake, ollama, or cli-agent (repeatable; a request names which it wants)",
      collectPeer,
      [],
    )
    .option("--ollama-url <url>", "base url of the Ollama daemon", DEFAULT_OLLAMA_URL)
    .option("--model <name>", "model name for the ollama executor", DEFAULT_OLLAMA_MODEL);
}

function addCliAgentFlags(command: Command): void {
  command
    .option(
      "--allow-cli-agent-public",
      "allow requests whose sender is not this node's identity to use cli-agent (required for mesh-client; also required for non-loopback binds)",
      false,
    )
    .option(
      "--cli-agent-binary <path>",
      "binary to spawn for the cli-agent executor (default: acpx)",
    )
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
    );
}

function addPeerFlags(command: Command): void {
  command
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
    );
}

function addRelayFlags(command: Command): void {
  command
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
    );
}

function addDiscoveryRoutingFlags(command: Command): void {
  command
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
    );
}

function addTrustFlags(command: Command): void {
  command
    .option(
      "--allowed-issuer <nodeId>",
      "only accept checkpoints from these node ids (repeatable)",
      collectPeer,
      [],
    )
    .option(
      "--grant-root <publicKeyHex>",
      "trust grants signed by this fleet root (repeatable); enabling any makes a grant required",
      collectPeer,
      [],
    )
    .option(
      "--deny-sender <nodeId>",
      "refuse this sender outright, ahead of any grant (repeatable)",
      collectPeer,
      [],
    );
}

function addLimitFlags(command: Command): void {
  command
    .option(
      "--max-concurrent-per-sender <count>",
      "requests one sender may have in flight here (0 disables)",
    )
    .option(
      "--max-requests-per-minute-per-sender <count>",
      "requests one sender may make per minute here (0 disables)",
    )
    .option(
      "--max-connections-per-address <count>",
      "sockets one client (an IPv4 address or IPv6 /64) may hold on the HTTP listener (0 disables)",
    )
    .option(
      "--max-connections <count>",
      "sockets the HTTP listener may hold open in total (0 disables); libp2p keeps its own cap of 300",
    )
    .option(
      "--trusted-proxy <address>",
      "an address or CIDR range exempt from the per-client cap, such as a reverse proxy (repeatable)",
      collectPeer,
      [],
    );
}

function addBindFlags(command: Command): void {
  command
    .option(
      "--grant <path>",
      "this node's own grant, presented when it pushes a checkpoint to a peer",
    )
    .option(
      "--require-checkpoint-proof",
      "refuse a checkpoint push that does not prove who is delivering it",
      false,
    )
    .option("--require-allowed-issuers", "refuse to start unless --allowed-issuer is set", false)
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
    .option(
      "--tls-key <path>",
      "path to TLS private key file (PEM); must be paired with --tls-cert",
    );
}

function addMdnsFlags(command: Command): void {
  command
    .option(
      "--mdns",
      "advertise this node via mDNS after binding (supplemental; --peer still works without mDNS)",
      false,
    )
    .option(
      "--mdns-host <ip>",
      "LAN interface IP to advertise via mDNS (default: listen host; 127.0.0.1 is loopback-only)",
    )
    .option(
      "--mdns-peers",
      "browse mDNS once after binding and add what it finds as public peers (never receive private work)",
      false,
    )
    .option("--mdns-peers-timeout <ms>", "how long the post-bind mDNS browse listens", "1500");
}

function addNostrAndLogFlags(command: Command): void {
  command
    .option(
      "--nostr-relay <url>",
      "nostr relay to announce on and read from (repeatable; no default set)",
      collectPeer,
      [],
    )
    .option(
      "--nostr",
      "publish a signed announcement to --nostr-relay after binding (optional; --peer still works without it)",
      false,
    )
    .option(
      "--nostr-peers",
      "read --nostr-relay once after binding and add verified announcements as public peers (never receive private work)",
      false,
    )
    .option("--nostr-peers-timeout <ms>", "how long the post-bind relay read waits", "3000")
    .option(
      "--nostr-announcer <nodeId>",
      "with --nostr-peers, accept relay announcements only from this node id (repeatable; default: anyone, capped at 64 peers)",
      collectPeer,
      [],
    )
    .option("--log-dir <path>", "append markdown logs to <path>/<log-name>.md (off unless set)")
    .option("--log-name <name>", "log file stem; one file per process")
    .option("--log-level <level>", "error, warn, info, or debug");
}

/** Declares every `start` flag on `program`, returning the command to chain. */
export function defineStartCommand(program: Command): Command {
  const command = program
    .command("start")
    .description("Start an HTTP mesh node with SQLite sessions");
  addBasicFlags(command);
  addCliAgentFlags(command);
  addPeerFlags(command);
  addRelayFlags(command);
  addDiscoveryRoutingFlags(command);
  addTrustFlags(command);
  addLimitFlags(command);
  addBindFlags(command);
  addMdnsFlags(command);
  addNostrAndLogFlags(command);
  return command;
}

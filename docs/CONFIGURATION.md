# Configuration

`mesh-node` and `mesh-client` take settings from CLI flags, `MESH_*` environment variables and an optional YAML file. `--help` on any command lists its flags.

## Precedence

Highest wins:

1. Flags passed on the command line.
2. `MESH_*` variables that are set, including those loaded from a `.env` file in the working directory. A real environment variable wins over `.env`.
3. The YAML config file.
4. Built-in defaults.

## Environment variables

[`.env.example`](../.env.example) lists every variable with its default and what it does. Copy it to `.env` and edit.

## Config files

| Binary | Default paths (first one that exists) | Explicit |
|---|---|---|
| `mesh-node` | `./mesh-node.yaml`, `./mesh-node.yml` | `--config <path>` |
| `mesh-client` | `./mesh-client.yaml`, `./mesh-client.yml` | `--config <path>` |

Examples: [`mesh-node.example.yaml`](../apps/mesh-node/examples/mesh-node.example.yaml) and [`mesh-client.example.yaml`](../apps/mesh-client/examples/mesh-client.example.yaml).

A missing default file is fine. A missing `--config` path is an error. Files are not merged with each other. A file must be one YAML mapping; unknown keys and unknown tags are errors.

If any `--peer` or `--public-peer` flag is given, the flags replace the file's `peers` list.

### `mesh-node` keys

| YAML key | Flag |
|---|---|
| `host` | `--host` |
| `port` | `--port` |
| `dataDir` | `--data-dir` |
| `executor` | `--executor` (`fake`, `ollama`, `cli-agent`; one or a list) |
| `ollamaUrl` | `--ollama-url` |
| `model` | `--model` |
| `peers` | list of `{ baseUrl, trustProfile: owned \| public }`: `--peer` / `--public-peer` |
| `transport` | `--transport` |
| `relay` | `--relay` |
| `relayServer` | `--relay-server` |
| `autoNat` | `--autonat` |
| `dcutr` | `--dcutr` |
| `gossip` | `--gossip` |
| `dht` | `--dht` |
| `bootstrapPeers` | `--bootstrap` (list) |
| `allowedPeers` | `--allowed-peer` (list) |
| `allowedIssuers` | `--allowed-issuer` (list) |
| `requireAllowedIssuers` | `--require-allowed-issuers` |
| `trustedGrantRoots` | `--grant-root` (list) |
| `deniedSenders` | `--deny-sender` (list) |
| `maxConcurrentPerSender` | `--max-concurrent-per-sender` |
| `maxRequestsPerMinutePerSender` | `--max-requests-per-minute-per-sender` |
| `maxConnectionsPerAddress` | `--max-connections-per-address` |
| `maxConnections` | `--max-connections` |
| `trustedProxies` | `--trusted-proxy` (list) |
| `requireCheckpointProof` | `--require-checkpoint-proof` |
| `grant` | `--grant` (path to this node's own grant) |
| `tlsCert` | `--tls-cert` |
| `tlsKey` | `--tls-key` |
| `mdns` | `--mdns` |
| `mdnsHost` | `--mdns-host` |
| `mdnsPeers` | `--mdns-peers` |
| `mdnsPeersTimeoutMs` | `--mdns-peers-timeout` |
| `nostrRelays` | `--nostr-relay` (list) |
| `nostr` | `--nostr` |
| `nostrPeers` | `--nostr-peers` |
| `nostrPeersTimeoutMs` | `--nostr-peers-timeout` |
| `nostrAnnouncers` | `--nostr-announcer` (list) |
| `logDir` | `--log-dir` |
| `logName` | `--log-name` |
| `logLevel` | `--log-level` |
| `libp2pPort` | `--libp2p-port` |
| `announceAddresses` | `--announce` (list) |
| `relayPeers` | `--relay-peer` (list) |
| `relayDataLimitBytes` | `--relay-data-limit-bytes` |
| `relayDurationLimitMs` | `--relay-duration-limit-ms` |
| `relayMaxReservations` | `--relay-max-reservations` |
| `cliAgentAgent` | `--cli-agent-agent` |
| `cliAgentBinary` | `--cli-agent-binary` |
| `cliAgentWorkspaceRoot` | `--cli-agent-workspace-root` |
| `cliAgentAllowedEnv` | `--cli-agent-allowed-env` (list) |
| `cliAgentTimeoutSeconds` | `--cli-agent-timeout-seconds` |

`tests/documented-config.test.ts` fails if the schema accepts a key that is not in this table.

The `cliAgent*` keys choose the binary the node spawns, its working directory and which environment variables reach it. A file can configure that executor but cannot expose it: `--allow-cli-agent-public` is flag-only. See [ADR 0011](adr/0011-cli-agent-executor.md).

### Not allowed in a file

| Setting | How to set it |
|---|---|
| `insecure`, `allowOpenRehydrate`, `allowOpenCheckpoints`, `allowCliAgentPublic` | flag only |
| `checkpointToken` (a secret) | `MESH_CHECKPOINT_TOKEN` or `--checkpoint-token` |

Putting any of these in a file is a parse error.

### `mesh-client` keys

| YAML key | Flag |
|---|---|
| `url` | `--url` |
| `fallbackUrls` | `--fallback-url` (list) |
| `stateDir` | `--state-dir` |
| `grant` | `--grant` (path to a grant file; needs `stateDir`) |
| `requireAttestation` | `--require-attestation` |
| `expectNodeId` | `--expect-node-id` |
| `logDir` | `--log-dir` |
| `logName` | `--log-name` |
| `logLevel` | `--log-level` |

Per-request settings such as `--message`, `--session-id` and `--private` are flags only.

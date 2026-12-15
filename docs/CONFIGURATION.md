# Configuration

Optional YAML config files for durable `mesh-node` and `mesh-client` settings. Files are never required, cannot hold secrets, and are validated strictly. Environment variables are listed in [`.env.example`](../.env.example).

## 2. Precedence

```text
explicit CLI flags (argv-sourced only)
  > MESH_* keys actually present in process.env (after loadMeshEnv)
  > YAML config file
  > built-in defaults
```

Env overlay must **not** use `nodeEnvDefaults()` / `clientEnvDefaults()` wholesale — those always materialize fallbacks (`host: "127.0.0.1"`, empty arrays, `autoNat: false`, …) and would wipe YAML whenever the var is unset.

## 3. File discovery

| Binary | Default paths (first existing) | Explicit |
|---|---|---|
| `mesh-node` | `./mesh-node.yaml`, `./mesh-node.yml` | `--config <path>` |
| `mesh-client` | `./mesh-client.yaml`, `./mesh-client.yml` | `--config <path>` |

- `--config` missing → hard error with path.
- Default path missing → continue (today’s behavior).
- No project+global merge in v1. No load from `data-dir`.

## 4. Curated file key allowlists

Schemas live in apps, `.strict()`. Keys below are the **only** accepted YAML keys. Do not derive by projecting `StartNodeOptionsSchema` (that mixes test seams).

### 4.1 Node — `MeshNodeFileConfigSchema` (allow)

| YAML key | Maps to |
|---|---|
| `host` | `--host` |
| `port` | `--port` (number in file; string/number accepted then coerced) |
| `dataDir` | `--data-dir` |
| `executor` | `--executor` (`fake` \| `ollama` \| `cli-agent`) |
| `ollamaUrl` | `--ollama-url` |
| `model` | `--model` |
| `peers` | array of `{ baseUrl, trustProfile: "owned"\|"public" }` → `--peer` / `--public-peer` |
| `transport` | `--transport` |
| `relay` | `--relay` |
| `relayServer` | `--relay-server` |
| `autoNat` | `--autonat` |
| `dcutr` | `--dcutr` |
| `gossip` | `--gossip` |
| `dht` | `--dht` |
| `bootstrapPeers` | `--bootstrap` (string[]) |
| `allowedPeers` | `--allowed-peer` (string[]) |
| `allowedIssuers` | `--allowed-issuer` (string[]) |
| `requireAllowedIssuers` | `--require-allowed-issuers` |
| `trustedGrantRoots` | `--grant-root` (string[]) |
| `deniedSenders` | `--deny-sender` (string[]) |
| `maxConcurrentPerSender` | `--max-concurrent-per-sender` (number) |
| `maxRequestsPerMinutePerSender` | `--max-requests-per-minute-per-sender` (number) |
| `maxConnectionsPerAddress` | `--max-connections-per-address` (number) |
| `maxConnections` | `--max-connections` (number) |
| `trustedProxies` | `--trusted-proxy` (list) |
| `requireCheckpointProof` | `--require-checkpoint-proof` |
| `grant` | `--grant` (this node's own credential) |
| `tlsCert` | `--tls-cert` |
| `tlsKey` | `--tls-key` |
| `mdns` | `--mdns` |
| `mdnsHost` | `--mdns-host` |
| `mdnsPeers` | `--mdns-peers` |
| `mdnsPeersTimeoutMs` | `--mdns-peers-timeout` |
| `nostrRelays` | `--nostr-relay` (string[]) |
| `nostr` | `--nostr` |
| `nostrPeers` | `--nostr-peers` |
| `nostrPeersTimeoutMs` | `--nostr-peers-timeout` |
| `nostrAnnouncers` | `--nostr-announcer` (string[]) |
| `logDir` | `--log-dir` |
| `logName` | `--log-name` |
| `logLevel` | `--log-level` |
| `libp2pPort` | `--libp2p-port` |
| `announceAddresses` | `--announce` (string[]) |
| `relayPeers` | `--relay-peer` (string[]) |
| `relayDataLimitBytes` | `--relay-data-limit-bytes` |
| `relayDurationLimitMs` | `--relay-duration-limit-ms` |
| `relayMaxReservations` | `--relay-max-reservations` |
| `cliAgentAgent` | `--cli-agent-agent` |
| `cliAgentBinary` | `--cli-agent-binary` |
| `cliAgentWorkspaceRoot` | `--cli-agent-workspace-root` |
| `cliAgentAllowedEnv` | `--cli-agent-allowed-env` (string[]) |
| `cliAgentTimeoutSeconds` | `--cli-agent-timeout-seconds` |

`tests/documented-config.test.ts` asserts this table lists every key
`MeshNodeFileConfigSchema` accepts, so a key cannot enter the file layer
without the trust decision being recorded here.

**On the `cliAgent*` keys.** They name the binary the node spawns, its cwd, and
which of the node's own environment variables reach it, and ADR 0011 calls that
executor high-blast-radius — so putting them in the file layer deserves saying
out loud rather than being inferred from a schema. It is accepted because the
file is operator-owned in the same way cwd `.env` is (§4.3 already routes the
checkpoint secret through it), and because two gates stand behind these keys
regardless of where they came from: `startNode` refuses `cli-agent` on a node
reachable beyond loopback without `--allow-cli-agent-public`, which is argv-only
per §4.2, and admission denies any request whose sender is not this node's own
identity. What stays argv-only is the *permission*, never the configuration.

### 4.2 Node — omit from file (flag-only / unsafe)

`insecure`, `allowOpenRehydrate`, `allowOpenCheckpoints` — pass on argv only.

### 4.3 Node + client — omit from file (secrets)

`checkpointToken` — **never in YAML**. Allowed via `MESH_CHECKPOINT_TOKEN` / cwd `.env` **and** `--checkpoint-token` on argv. File presence → parse error: `checkpointToken cannot be set from config; use MESH_CHECKPOINT_TOKEN or --checkpoint-token`.

### 4.4 Client — `MeshClientFileConfigSchema` (allow)

| YAML key | Maps to |
|---|---|
| `url` | default `--url` / `MESH_NODE_URL` |
| `fallbackUrls` | default `--fallback-url` list |
| `stateDir` | default `--state-dir` |
| `grant` | default `--grant` / `MESH_GRANT` (path to a grant file; needs `stateDir`) |
| `requireAttestation` | default `--require-attestation` |
| `expectNodeId` | default `--expect-node-id` |
| `logDir` | `--log-dir` |
| `logName` | `--log-name` |
| `logLevel` | `--log-level` |

Per-turn knobs (`message`, `sessionId`, `private`, `json`, checkpoint fetch paths) stay argv-only — not in the file schema.

## 5. Merge algorithm

```text
1. builtIns          ← hardcoded secure defaults
2. fromFile          ← YAML parse + Zod .strict() (or {} if no file)
3. fromEnvPresent    ← ONLY keys whose MESH_* var is present in process.env
                       after loadMeshEnv() (typeof env[KEY] === "string")
4. fromCli           ← ONLY options with Commander source === "cli"
result = { ...builtIns, ...fromFile, ...fromEnvPresent, ...fromCli }
```

Env key map (node) — include in `fromEnvPresent` only when present:

| Env var | Config key |
|---|---|
| `MESH_NODE_HOST` | `host` |
| `MESH_NODE_PORT` | `port` |
| `MESH_DATA_DIR` | `dataDir` |
| `MESH_OLLAMA_URL` | `ollamaUrl` |
| `MESH_OLLAMA_MODEL` | `model` |
| `MESH_ALLOWED_PEERS` | `allowedPeers` |
| `MESH_AUTONAT` | `autoNat` (`=== "1"`) |
| `MESH_DCUTR` | `dcutr` |
| `MESH_DHT` | `dht` |
| `MESH_BOOTSTRAP_PEERS` | `bootstrapPeers` |
| `MESH_NOSTR_RELAYS` | `nostrRelays` |
| `MESH_NOSTR_ANNOUNCERS` | `nostrAnnouncers` |
| `MESH_ALLOWED_ISSUERS` | `allowedIssuers` |
| `MESH_REQUIRE_CHECKPOINT_ISSUERS` | `requireAllowedIssuers` |
| `MESH_GRANT_ROOTS` | `trustedGrantRoots` |
| `MESH_DENIED_SENDERS` | `deniedSenders` |
| `MESH_MAX_CONCURRENT_PER_SENDER` | `maxConcurrentPerSender` |
| `MESH_MAX_REQUESTS_PER_MINUTE_PER_SENDER` | `maxRequestsPerMinutePerSender` |
| `MESH_MAX_CONNECTIONS_PER_ADDRESS` | `maxConnectionsPerAddress` |
| `MESH_MAX_CONNECTIONS` | `maxConnections` |
| `MESH_TRUSTED_PROXIES` | `trustedProxies` (comma-separated) |
| `MESH_REQUIRE_CHECKPOINT_PROOF` | `requireCheckpointProof` |
| `MESH_NODE_GRANT` | `grant` |
| `MESH_EXECUTOR` | `executor` (comma separated) |
| `MESH_CHECKPOINT_TOKEN` | `checkpointToken` (never from file) |
| `MESH_LOG_DIR` | `logDir` |
| `MESH_LOG_NAME` | `logName` |
| `MESH_LOG_LEVEL` | `logLevel` |

Client: `MESH_NODE_URL` → `url`, `MESH_CHECKPOINT_TOKEN` → token (env/argv only), log knobs same as node.

After merge, existing `startNode()` / client gates run unchanged. No second validation layer in core.

## 6. Explicit-flag detection

After `program.parse`, build `fromCli` via Commander 15 `getOptionValueSource(name) === "cli"` (or equivalent). Defaults Commander materializes must not enter `fromCli`.

## 7. Peer merge rule

If any `--peer` / `--public-peer` is in `fromCli`, flag peers **replace** file `peers[]`. Otherwise use file peers.

## 8. YAML features

Allow comments. Reject unknown keys, multi-doc, `!!js` tags, includes, env-interpolation in file. Anchors OK if they collapse to a Zod-valid object.

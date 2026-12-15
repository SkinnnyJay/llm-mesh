# prove-m7-nat — Operator checklist for two-host AutoNAT / DCUtR / relay proof

> **Scope:** This runbook proves that `--autonat` and `--dcutr` work across a real
> home-router NAT boundary, and that DCUtR upgrades a relayed connection to a direct
> one.  It is **manual** — every step requires two physical (or cloud) hosts behind
> separate NAT devices.
>
> **What the Docker multi-host proof does NOT prove:**
> `scripts/prove-m7-multihost.sh` isolates two Docker networks on _one_ machine.
> Docker drops cross-network traffic at the bridge level, which is not the same as
> a home router that rewrites source ports and times out mappings.  Symmetric NATs
> (common on carrier-grade hardware) defeat DCUtR entirely; there is nothing in the
> Docker proof that exercises timing-sensitive simultaneous-dial or router behaviour.
> See ADR 0007 for the full reasoning.

---

## Prerequisites

### On both hosts

- Node ≥ 20 with this repo built (`npm run build`)
- Outbound TCP unrestricted (most home routers allow this)
- A mutually reachable relay node (see step 3 below)

### Relay host (can be one of the two, or a VPS)

- The relay node must be publicly reachable, i.e. at a fixed IP or DNS name,
  **and** its libp2p TCP port must be port-forwarded through any NAT in front of it,
  or the relay must itself sit on a machine with a public IP.
- The relay is started with `--relay-server`; it does NOT need `--autonat` or
  `--dcutr`.

---

## Steps

### 0. Read each host's node id

A node that is reachable beyond loopback refuses to start until it knows which
checkpoint issuers to accept. On every host, start a loopback node once to create
its identity, stop it with Ctrl-C after `listening`, then note the `node_…` id on
the `identity` line:

```bash
npm run mesh-node -- start --port 8787
npm run mesh-node -- doctor --data-dir ./.mesh-data
```

Call them `$RELAY_NODE_ID`, `$NODE_A_ID` and `$NODE_B_ID`. If two roles share a
machine, give each its own `--data-dir`.

### 1. Start the relay on a reachable host

```bash
# On relay host (public IP or forwarded port)
npm run mesh-node -- start \
  --host 0.0.0.0 \
  --libp2p-port 4001 \
  --transport libp2p \
  --relay-server \
  --allowed-issuer "$RELAY_NODE_ID"
```

If the public address is forwarded rather than bound on the host, also pass
`--announce /ip4/<PUBLIC_IP>/tcp/4001`.

Note the `/ip4/<PUBLIC_IP>/tcp/4001/p2p/<RELAY_PEER_ID>` multiaddr from the logs.
Call it `$RELAY_ADDR` below.

---

### 2. Start Node A (behind NAT A)

Node A will accept the chat session; it needs a relay reservation because its
address is not routable from Node B's NAT.

```bash
npm run mesh-node -- start \
  --host 0.0.0.0 \
  --port 8787 \
  --libp2p-port 4101 \
  --transport both \
  --relay \
  --relay-peer "$RELAY_ADDR" \
  --allowed-issuer "$NODE_B_ID" \
  --autonat \
  --dcutr \
  --insecure
```

Confirm in the logs:
- `listening (/ip4/…/tcp/4101/p2p/…)` — local address
- `listening (/dns4/<relay-host>/…/p2p-circuit/p2p/…)` — circuit address
- `/libp2p/autonat/1.0.0` registered (look for `autonat service started`)

`--insecure` is needed because the HTTP listener is then cleartext on the local
network, so use a network you trust.

Record the circuit address as `$WORKER_CIRCUIT` and the Node A mesh nodeId
(`$NODE_A_ID` from step 0) as
`$WORKER_NODE_ID`.

---

### 3. Start Node B (behind NAT B)

Node B acts as the gateway; it dials Node A through the relay.

```bash
npm run mesh-node -- start \
  --host 0.0.0.0 \
  --port 8788 \
  --libp2p-port 4102 \
  --transport both \
  --relay \
  --relay-peer "$RELAY_ADDR" \
  --peer "$WORKER_CIRCUIT" \
  --allowed-issuer "$NODE_A_ID" \
  --autonat \
  --dcutr \
  --insecure
```

---

### 4. Verify the connection is relayed first, then upgrades

Send a chat from Node B's client API:

```bash
npm run mesh-client -- chat \
  --url http://localhost:8788 \
  --message "hello from B" \
  --session-id nat-proof-01
```

Then check Node B's logs for a DCUtR upgrade event.  libp2p logs
`"direct connection upgraded via DCUtR"` (or similar) when the hole punch
succeeds.  If the router does not cooperate the connection stays relayed —
this is still a valid result but does NOT count as a DCUtR proof.

---

### 5. Verify AutoNAT reachability verdict

```bash
# On Node A — look for autonat verdict in logs
npm run mesh-node -- doctor --data-dir ./.mesh-data
```

AutoNAT probes from peers that dial back Node A's observed addresses.
With only one other peer the sample is small; add more peers or run the
public bootstrap node for a stronger verdict.

---

### 6. Record the outcome

Set `MESH_NAT_OPERATOR_CONFIRMED=1` and run the gate script to record that
you have completed the manual verification steps:

```bash
MESH_NAT_LIVE=1 MESH_NAT_OPERATOR_CONFIRMED=1 \
  ./scripts/prove-m7-nat.sh
```

With `MESH_NAT_LIVE=1` alone the script prints the checklist and exits 2. Without
it the script skips and exits 0, which proves nothing.

---

## What counts as "proven"

| Claim | How to confirm |
|---|---|
| AutoNAT is wired up | Both nodes register `/libp2p/autonat/1.0.0` and emit a reachability verdict |
| DCUtR upgrade works | Node B logs a direct-connection upgrade after the initial relayed dial |
| Work still flows | `mesh-client chat` returns the expected echo |
| Policy unchanged | Private-work refusal still holds across the hole-punched connection |

Symmetric NATs defeat DCUtR.  If both hosts are behind symmetric NAT the
connection stays relayed; this runbook still proves circuit relay across real
internet paths, just not hole punching.  Note the NAT type in your record.

---

## What is still open after this runbook

- Symmetric-NAT fallback (permanent relay, no upgrade path)
- TURN/ICE fallback for environments where libp2p DCUtR cannot punch through
- Public AutoNAT bootstrap pool (without one, the verdict sample size is tiny)
- Carrier-grade NAT (CGN) behaviour — some ISPs share public IPs across
  thousands of customers; port-forwarding is impossible without IPv6

See ADR 0007 (`docs/adr/0007-nat-traversal-autonat-dcutr.md`) and
`docs/research/research-02-section-33-status.md` question 7 (Q7 DCUtR).

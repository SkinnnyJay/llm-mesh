/**
 * M7e gate — Nostr discovery against a relay that is trying to hurt you.
 *
 * ADR 0009 shipped the adapter with its untested surface named: no hostile
 * relay, no scale. This gate is that test. The relay is the in-memory stand-in
 * the M7d gate uses, taught to misbehave. Every announcement in it is validly
 * signed, because signatures are free to make and the interesting attacks are
 * the ones that survive verification.
 *
 * H1: a relay streaming thousands of valid announcements cannot grow the
 *     gateway's peer list past its discovery budget
 * H2: an announced address the gateway should never dial (link-local,
 *     credentials, a path, a non-http scheme) never becomes a peer
 * H3: a relay that accepts the subscription and sends nothing cannot stall
 *     startup past the browse window
 * H4: a relay that ignores the filter and sends other kinds and garbage yields
 *     no peers and no crash
 * H6: with `--nostr-announcer`, a node named by the operator is found even
 *     behind a flood that would otherwise have spent the whole budget
 *
 * That an announcement cannot change how a configured peer is trusted is
 * covered where the merge is unit tested (discovery-merge.test.ts).
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import { canonicalBytes } from "@mesh/protocol";
import type { Event as NostrEvent } from "nostr-tools/core";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { afterEach, describe, expect, it } from "vitest";
import {
  createNostrDiscovery,
  MESH_NOSTR_D_TAG,
  MESH_NOSTR_KIND,
} from "../../adapters/discovery-nostr/src/index.js";
import {
  createFakeRelayPool,
  type FakeRelayPool,
} from "../../adapters/discovery-nostr/tests/fake-relay-pool.js";
import { MAX_DISCOVERED_PEERS_PER_SOURCE } from "../../apps/mesh-node/src/discovery.js";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const RELAY = "wss://relay.invalid";

const running: RunningNode[] = [];
const dataDirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.stop();
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-m7e-${label}-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dir);
  return dir;
}

/** A validly signed announcement, by default from a fresh node. */
async function announcement(
  baseUrl: string,
  identity?: IdentityProvider,
): Promise<NostrEvent> {
  identity ??= await createIdentityFromSeed(randomBytes(32));
  const nowMs = Date.now();
  const signable = {
    protocol: "mesh/1" as const,
    nodeId: await identity.getNodeId(),
    baseUrl,
    trustProfile: "owned" as const,
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + 600_000,
    publicKey: Buffer.from(await identity.getPublicKey()).toString("hex"),
  };
  return finalizeEvent(
    {
      kind: MESH_NOSTR_KIND,
      created_at: Math.floor(nowMs / 1000),
      tags: [["d", MESH_NOSTR_D_TAG]],
      content: JSON.stringify({
        ...signable,
        signature: Buffer.from(await identity.sign(canonicalBytes(signable))).toString("hex"),
      }),
    },
    generateSecretKey(),
  );
}

async function publish(pool: FakeRelayPool, events: NostrEvent[]): Promise<void> {
  await Promise.all(events.flatMap((event) => pool.publish([RELAY], event)));
}

function browseThroughRelay(pool: FakeRelayPool, announcers?: string[]) {
  return async function* browse(signal: AbortSignal) {
    const discovery = createNostrDiscovery({
      relays: [RELAY],
      nodeId: "node_browser",
      baseUrl: "http://127.0.0.1:0",
      _pool: pool,
      ...(announcers === undefined ? {} : { announcers }),
    });
    try {
      yield* discovery.browse(signal);
    } finally {
      await discovery.close();
    }
  };
}

async function startGateway(
  pool: FakeRelayPool,
  options: Partial<Parameters<typeof startNode>[0]> = {},
): Promise<RunningNode> {
  const node = await startNode({
    port: 0,
    dataDir: await tempDir("gateway"),
    nostrRelays: [RELAY],
    nostrPeers: true,
    nostrPeersTimeoutMs: 500,
    browseNostrPeers: browseThroughRelay(pool),
    ...options,
  });
  running.push(node);
  return node;
}

async function peerCount(baseUrl: string): Promise<number> {
  const stats = (await (await fetch(`${baseUrl}/v1/stats`)).json()) as {
    peerCount: number;
  };
  return stats.peerCount;
}

describe("M7e gate — a hostile Nostr relay", () => {
  it("H1: a flood of valid announcements stops at the discovery budget", { timeout: 60_000 }, async () => {
    const pool = createFakeRelayPool();
    const flood = await Promise.all(
      Array.from({ length: 600 }, (_, i) => announcement(`http://127.0.0.1:${20_000 + i}`)),
    );

    // Trickled during the browse window rather than stored up front: a burst
    // is cut by the adapter's verification queue, a stream is not.
    const gatewayStarting = startGateway(pool, { nostrPeersTimeoutMs: 3_000 });
    for (let i = 0; i < flood.length; i += 50) {
      await publish(pool, flood.slice(i, i + 50));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const gateway = await gatewayStarting;

    expect(await peerCount(gateway.baseUrl)).toBe(MAX_DISCOVERED_PEERS_PER_SOURCE);
  });

  it("H2: an address the gateway should never dial never becomes a peer", async () => {
    const pool = createFakeRelayPool();
    const refused = [
      "http://169.254.169.254",
      "http://[fe80::1]:8787",
      "http://user:secret@127.0.0.1:8787",
      "http://127.0.0.1:8787/v1/execute",
      "http://127.0.0.1:8787?next=http://elsewhere",
      "file:///etc/passwd",
      "ftp://127.0.0.1:21",
      "not a url",
    ];
    await publish(pool, await Promise.all(refused.map((address) => announcement(address))));
    await publish(pool, [await announcement("http://127.0.0.1:8787")]);

    const gateway = await startGateway(pool);

    expect(await peerCount(gateway.baseUrl)).toBe(1);
  });

  it("H3: a relay that never answers cannot stall startup", { timeout: 20_000 }, async () => {
    const pool = createFakeRelayPool();
    await publish(pool, [await announcement("http://127.0.0.1:8787")]);
    pool.faults.set(RELAY, "stall");

    const startedAt = Date.now();
    const gateway = await startGateway(pool, { nostrPeersTimeoutMs: 500 });

    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(await peerCount(gateway.baseUrl)).toBe(0);
  });

  it("H4: a relay that ignores the filter yields no peers from what it sends", async () => {
    const pool = createFakeRelayPool();
    pool.faults.set(RELAY, "ignore-filter");
    const junk = [
      finalizeEvent(
        { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: "hello" },
        generateSecretKey(),
      ),
      finalizeEvent(
        {
          kind: MESH_NOSTR_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [["d", MESH_NOSTR_D_TAG]],
          content: "{not json",
        },
        generateSecretKey(),
      ),
      finalizeEvent(
        {
          kind: MESH_NOSTR_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [["d", MESH_NOSTR_D_TAG]],
          content: "x".repeat(64 * 1024),
        },
        generateSecretKey(),
      ),
    ];
    await publish(pool, junk);

    const gateway = await startGateway(pool);

    expect(await peerCount(gateway.baseUrl)).toBe(0);
  });

  it("H6: a named announcer is found behind a flood that fills the budget", { timeout: 60_000 }, async () => {
    const pool = createFakeRelayPool();
    const flood = await Promise.all(
      Array.from({ length: 2 * MAX_DISCOVERED_PEERS_PER_SOURCE }, (_, i) =>
        announcement(`http://127.0.0.1:${20_000 + i}`),
      ),
    );
    const named = await createIdentityFromSeed(randomBytes(32));
    // The flood is stored first, so it is replayed first: without a named
    // announcer it alone would spend the budget.
    await publish(pool, flood);
    await publish(pool, [await announcement("http://127.0.0.1:8787", named)]);

    const gateway = await startGateway(pool, {
      browseNostrPeers: browseThroughRelay(pool, [await named.getNodeId()]),
    });

    expect(await peerCount(gateway.baseUrl)).toBe(1);
  });
});

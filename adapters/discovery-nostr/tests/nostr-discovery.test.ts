import { createIdentityFromSeed } from "@mesh/identity";
import { canonicalBytes } from "@mesh/protocol";
import type { Event as NostrEvent } from "nostr-tools/core";
import { finalizeEvent, generateSecretKey, verifyEvent } from "nostr-tools/pure";
import { describe, expect, it, vi } from "vitest";
import type { DiscoveredPeer } from "../src/announcement.js";
import {
  createNostrDiscovery,
  MESH_NOSTR_D_TAG,
  MESH_NOSTR_KIND,
} from "../src/nostr-discovery.js";
import { createFakeRelayPool, type FakeRelayPool } from "./fake-relay-pool.js";

const RELAY_A = "wss://relay-a.test";
const RELAY_B = "wss://relay-b.test";

function seed(byte: number): Uint8Array {
  return new Uint8Array(32).fill(byte);
}

function tagValue(event: NostrEvent, name: string): string | undefined {
  return event.tags.find(([tag]) => tag === name)?.[1];
}

/** Collects at most `count` peers, or fewer if the browse ends first. */
async function collect(
  peers: AsyncIterable<DiscoveredPeer>,
  count: number,
): Promise<DiscoveredPeer[]> {
  const found: DiscoveredPeer[] = [];
  if (count === 0) return found;
  for await (const peer of peers) {
    found.push(peer);
    if (found.length >= count) break;
  }
  return found;
}

async function nodeDiscovery(
  pool: FakeRelayPool,
  seedByte: number,
  baseUrl: string,
  overrides: Record<string, unknown> = {},
) {
  const identity = await createIdentityFromSeed(seed(seedByte));
  const discovery = createNostrDiscovery({
    relays: [RELAY_A],
    nodeId: await identity.getNodeId(),
    baseUrl,
    identity,
    _pool: pool,
    ...overrides,
  });
  return { identity, discovery };
}

describe("createNostrDiscovery options", () => {
  it("refuses to build without a relay, because there is no default relay set", () => {
    expect(() =>
      createNostrDiscovery({ relays: [], nodeId: "node_a", baseUrl: "http://127.0.0.1:1" }),
    ).toThrow(/at least one relay url is required/);
  });

  it("refuses a relay url that is not a websocket url", () => {
    expect(() =>
      createNostrDiscovery({
        relays: ["https://relay.example"],
        nodeId: "node_a",
        baseUrl: "http://127.0.0.1:1",
      }),
    ).toThrow(/ws:\/\/ or wss:\/\//);
  });

  it("derives the same relay pubkey from the same mesh identity", async () => {
    const pool = createFakeRelayPool();
    const first = await nodeDiscovery(pool, 8, "http://127.0.0.1:1");
    const second = await nodeDiscovery(pool, 8, "http://127.0.0.1:1");

    await expect(first.discovery.nostrPublicKey).resolves.toBe(
      await second.discovery.nostrPublicKey,
    );

    await first.discovery.close();
    await second.discovery.close();
  });
});

describe("advertise()", () => {
  it("publishes an addressable mesh event a relay would accept", async () => {
    const pool = createFakeRelayPool();
    const { identity, discovery } = await nodeDiscovery(pool, 11, "http://10.0.0.4:8787");

    await discovery.advertise();

    expect(pool.accepted).toHaveLength(1);
    const event = pool.accepted[0]!;
    expect(event.kind).toBe(MESH_NOSTR_KIND);
    expect(tagValue(event, "d")).toBe(MESH_NOSTR_D_TAG);
    // NIP-40: relays that honour it drop the event when the claim dies.
    expect(Number(tagValue(event, "expiration"))).toBeGreaterThan(event.created_at);
    expect(verifyEvent(event)).toBe(true);

    const announcement = JSON.parse(event.content) as Record<string, unknown>;
    expect(announcement.nodeId).toBe(await identity.getNodeId());
    expect(announcement.baseUrl).toBe("http://10.0.0.4:8787");
    expect(announcement.signature).toMatch(/^[0-9a-f]{128}$/);

    await discovery.close();
  });

  it("succeeds when one relay is down and another accepts", async () => {
    const pool = createFakeRelayPool();
    pool.faults.set(RELAY_B, "refuse");
    const { discovery } = await nodeDiscovery(pool, 12, "http://10.0.0.5:8787", {
      relays: [RELAY_A, RELAY_B],
    });

    await expect(discovery.advertise()).resolves.toEqual([RELAY_A]);
    expect(pool.accepted).toHaveLength(1);

    await discovery.close();
  });

  it("reports failure when every relay refuses", async () => {
    const pool = createFakeRelayPool();
    pool.faults.set(RELAY_A, "refuse");
    const { discovery } = await nodeDiscovery(pool, 13, "http://10.0.0.6:8787");

    await expect(discovery.advertise()).rejects.toThrow(/no nostr relay accepted/);

    await discovery.close();
  });

  // An unreachable relay resolves with "connection failure: …" instead of
  // rejecting, so a fulfilled publish is not by itself a published announcement.
  it("does not count an unreachable relay as having accepted", async () => {
    const pool = createFakeRelayPool();
    pool.faults.set(RELAY_A, "unreachable");
    const { discovery } = await nodeDiscovery(pool, 15, "http://10.0.0.22:8787");

    await expect(discovery.advertise()).rejects.toThrow(/no nostr relay accepted/);

    await discovery.close();
  });

  it("counts only the relays that really took the announcement", async () => {
    const pool = createFakeRelayPool();
    pool.faults.set(RELAY_A, "unreachable");
    const { discovery } = await nodeDiscovery(pool, 16, "http://10.0.0.23:8787", {
      relays: [RELAY_A, RELAY_B],
    });

    await expect(discovery.advertise()).resolves.toEqual([RELAY_B]);

    await discovery.close();
  });

  // Addressable events replace per (pubkey, kind, `d`), so a node that keeps
  // restating itself leaves one current record rather than a growing pile.
  it("replaces its own previous announcement instead of adding one", async () => {
    const pool = createFakeRelayPool();
    const { discovery } = await nodeDiscovery(pool, 14, "http://10.0.0.7:8787");

    await discovery.advertise();
    await discovery.advertise();

    expect(pool.accepted).toHaveLength(2);
    expect(pool.storedEvents()).toHaveLength(1);

    await discovery.close();
  });
});

describe("browse()", () => {
  it("finds a peer that announced before this node started listening", async () => {
    const pool = createFakeRelayPool();
    const advertiser = await nodeDiscovery(pool, 21, "http://10.0.0.8:8787");
    await advertiser.discovery.advertise();

    const browser = await nodeDiscovery(pool, 22, "http://10.0.0.9:8787");
    const found = await collect(browser.discovery.browse(), 1);

    expect(found).toEqual([
      {
        baseUrl: "http://10.0.0.8:8787",
        nodeId: await advertiser.identity.getNodeId(),
        trustProfile: "owned",
        verified: true,
      },
    ]);

    await advertiser.discovery.close();
    await browser.discovery.close();
  });

  it("finds a peer that announces while the browse is open", async () => {
    const pool = createFakeRelayPool();
    const browser = await nodeDiscovery(pool, 23, "http://10.0.0.10:8787");
    const iterator = browser.discovery.browse()[Symbol.asyncIterator]();
    const pending = iterator.next();

    const advertiser = await nodeDiscovery(pool, 24, "http://10.0.0.11:8787");
    await advertiser.discovery.advertise();

    const result = await pending;
    expect((result.value as DiscoveredPeer).baseUrl).toBe("http://10.0.0.11:8787");

    await iterator.return?.();
    await advertiser.discovery.close();
    await browser.discovery.close();
  });

  it("yields one peer when two relays carry the same announcement", async () => {
    const pool = createFakeRelayPool();
    const advertiser = await nodeDiscovery(pool, 25, "http://10.0.0.12:8787", {
      relays: [RELAY_A, RELAY_B],
    });
    await advertiser.discovery.advertise();

    const browser = await nodeDiscovery(pool, 26, "http://10.0.0.13:8787", {
      relays: [RELAY_A, RELAY_B],
    });
    const iterator = browser.discovery.browse()[Symbol.asyncIterator]();
    const first = await iterator.next();

    expect((first.value as DiscoveredPeer).baseUrl).toBe("http://10.0.0.12:8787");
    // A second peer would have to come from somewhere else; nothing else exists.
    const second = await Promise.race([
      iterator.next(),
      new Promise<"quiet">((resolve) => setTimeout(() => resolve("quiet"), 50)),
    ]);
    expect(second).toBe("quiet");

    await iterator.return?.();
    await advertiser.discovery.close();
    await browser.discovery.close();
  });

  // Anyone can write to a relay, so a valid Nostr event proves the relay's
  // pipe worked — not that the mesh node id inside it is real.
  it("ignores an event whose mesh claim is unsigned", async () => {
    const pool = createFakeRelayPool();
    const nowMs = Date.now();
    const content = JSON.stringify({
      protocol: "mesh/1",
      nodeId: "node_squatter",
      baseUrl: "http://attacker.example:8787",
      trustProfile: "owned",
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 600_000,
    });
    await Promise.all(
      pool.publish(
        [RELAY_A],
        finalizeEvent(
          {
            kind: MESH_NOSTR_KIND,
            created_at: Math.floor(nowMs / 1000),
            tags: [["d", MESH_NOSTR_D_TAG]],
            content,
          },
          generateSecretKey(),
        ),
      ),
    );

    const browser = await nodeDiscovery(pool, 27, "http://10.0.0.14:8787");
    const found = await Promise.race([
      collect(browser.discovery.browse(), 1),
      new Promise<"quiet">((resolve) => setTimeout(() => resolve("quiet"), 50)),
    ]);

    expect(found).toBe("quiet");
    await browser.discovery.close();
  });

  it("ignores an event that claims a node id it cannot prove", async () => {
    const pool = createFakeRelayPool();
    const victim = await createIdentityFromSeed(seed(28));
    const attacker = await createIdentityFromSeed(seed(29));
    const nowMs = Date.now();

    const signable = {
      protocol: "mesh/1" as const,
      nodeId: await victim.getNodeId(),
      baseUrl: "http://attacker.example:8787",
      trustProfile: "owned" as const,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 600_000,
      publicKey: Buffer.from(await attacker.getPublicKey()).toString("hex"),
    };
    const content = JSON.stringify({
      ...signable,
      signature: Buffer.from(await attacker.sign(canonicalBytes(signable))).toString("hex"),
    });
    await Promise.all(
      pool.publish(
        [RELAY_A],
        finalizeEvent(
          {
            kind: MESH_NOSTR_KIND,
            created_at: Math.floor(nowMs / 1000),
            tags: [["d", MESH_NOSTR_D_TAG]],
            content,
          },
          generateSecretKey(),
        ),
      ),
    );

    const browser = await nodeDiscovery(pool, 30, "http://10.0.0.15:8787");
    const found = await Promise.race([
      collect(browser.discovery.browse(), 1),
      new Promise<"quiet">((resolve) => setTimeout(() => resolve("quiet"), 50)),
    ]);

    expect(found).toBe("quiet");
    await browser.discovery.close();
  });

  it("reads an unsigned announcement, marked unverified, when the caller opts in", async () => {
    const pool = createFakeRelayPool();
    const nowMs = Date.now();
    await Promise.all(
      pool.publish(
        [RELAY_A],
        finalizeEvent(
          {
            kind: MESH_NOSTR_KIND,
            created_at: Math.floor(nowMs / 1000),
            tags: [["d", MESH_NOSTR_D_TAG]],
            content: JSON.stringify({
              protocol: "mesh/1",
              nodeId: "node_unsigned",
              baseUrl: "http://10.0.0.16:8787",
              trustProfile: "public",
              issuedAtMs: nowMs,
              expiresAtMs: nowMs + 600_000,
            }),
          },
          generateSecretKey(),
        ),
      ),
    );

    const browser = await nodeDiscovery(pool, 31, "http://10.0.0.17:8787", {
      requireSigned: false,
    });
    const found = await collect(browser.discovery.browse(), 1);

    expect(found[0]).toEqual({
      baseUrl: "http://10.0.0.16:8787",
      nodeId: "node_unsigned",
      trustProfile: "public",
      verified: false,
    });

    await browser.discovery.close();
  });

  it("ends the browse and closes the subscription when the signal aborts", async () => {
    const pool = createFakeRelayPool();
    const { discovery } = await nodeDiscovery(pool, 32, "http://10.0.0.18:8787");

    const controller = new AbortController();
    const iterator = discovery.browse(controller.signal)[Symbol.asyncIterator]();
    const pending = iterator.next();
    expect(pool.openSubscriptions).toBe(1);

    controller.abort();

    expect((await pending).done).toBe(true);
    expect(pool.openSubscriptions).toBe(0);

    await discovery.close();
  });

  it("removes its abort listener when iteration ends early", async () => {
    const pool = createFakeRelayPool();
    const { discovery } = await nodeDiscovery(pool, 33, "http://10.0.0.19:8787");
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    const signal = {
      aborted: false,
      addEventListener,
      removeEventListener,
    } as unknown as AbortSignal;

    const iterator = discovery.browse(signal)[Symbol.asyncIterator]();

    await iterator.return?.();

    const listener = addEventListener.mock.calls[0]?.[1];
    expect(listener).toEqual(expect.any(Function));
    expect(removeEventListener).toHaveBeenCalledWith("abort", listener);
    await discovery.close();
  });

  it("ends immediately when the signal is already aborted", async () => {
    const pool = createFakeRelayPool();
    const { discovery } = await nodeDiscovery(pool, 33, "http://10.0.0.19:8787");

    const controller = new AbortController();
    controller.abort();

    const iterator = discovery.browse(controller.signal)[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(true);

    await discovery.close();
  });

  // Throughput-bound, not latency-bound: it verifies 300 signatures at the
  // adapter's bounded concurrency before asserting the buffer cap, so under a
  // loaded parallel suite the default 5s budget is not enough.
  it("bounds buffered relay events when a consumer is temporarily idle", { timeout: 30_000 }, async () => {
    const pool = createFakeRelayPool();
    const browser = await nodeDiscovery(pool, 34, "http://10.0.0.34:8787", {
      requireSigned: false,
    });
    const iterator = browser.discovery.browse()[Symbol.asyncIterator]();
    const secret = generateSecretKey();
    const nowMs = Date.now();

    await Promise.all(
      Array.from({ length: 300 }, (_, index) =>
        pool.publish(
          [RELAY_A],
          finalizeEvent(
            {
              kind: MESH_NOSTR_KIND,
              created_at: Math.floor(nowMs / 1000),
              tags: [["d", MESH_NOSTR_D_TAG]],
              content: JSON.stringify({
                protocol: "mesh/1",
                nodeId: `node_buffered_${index}`,
                baseUrl: `http://10.0.1.${index}:8787`,
                trustProfile: "public",
                issuedAtMs: nowMs,
                expiresAtMs: nowMs + 600_000,
              }),
            },
            secret,
          ),
        ),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    const retained = await Promise.all(Array.from({ length: 256 }, () => iterator.next()));
    expect(retained).toHaveLength(256);
    await expect(
      Promise.race([
        iterator.next(),
        new Promise<"quiet">((resolve) => setTimeout(() => resolve("quiet"), 50)),
      ]),
    ).resolves.toBe("quiet");

    await iterator.return?.();
    await browser.discovery.close();
  });

  it("bounds in-flight announcement verification during a relay burst", async () => {
    const pool = createFakeRelayPool();
    let started = 0;
    const browser = await nodeDiscovery(pool, 35, "http://10.0.0.35:8787", {
      _decodeAnnouncement: () => {
        started += 1;
        return new Promise(() => {
          // Keep each verification pending so the test observes concurrent work.
        });
      },
    });
    const iterator = browser.discovery.browse()[Symbol.asyncIterator]();
    const secret = generateSecretKey();
    const nowMs = Date.now();

    await Promise.all(
      Array.from({ length: 64 }, (_, index) =>
        pool.publish(
          [RELAY_A],
          finalizeEvent(
            {
              kind: MESH_NOSTR_KIND,
              created_at: Math.floor(nowMs / 1000),
              tags: [["d", MESH_NOSTR_D_TAG]],
              content: JSON.stringify({ node: index }),
            },
            secret,
          ),
        ),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(started).toBeLessThanOrEqual(16);

    await iterator.return?.();
    await browser.discovery.close();
  });
});

describe("browse() with named announcers", () => {
  it("yields only announcements from the node ids it was given", async () => {
    const pool = createFakeRelayPool();
    const named = await nodeDiscovery(pool, 41, "http://10.0.0.41:8787");
    const stranger = await nodeDiscovery(pool, 42, "http://10.0.0.42:8787");
    await stranger.discovery.advertise();
    await named.discovery.advertise();

    const browser = await nodeDiscovery(pool, 43, "http://10.0.0.43:8787", {
      announcers: [await named.identity.getNodeId()],
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const found: DiscoveredPeer[] = [];
    for await (const peer of browser.discovery.browse(controller.signal)) found.push(peer);

    expect(found.map((peer) => peer.baseUrl)).toEqual(["http://10.0.0.41:8787"]);

    await named.discovery.close();
    await stranger.discovery.close();
    await browser.discovery.close();
  });

  it("never spends a verification on a stranger", async () => {
    // A flood of strangers would otherwise fill the verification queue and
    // crowd a named announcer out of it.
    const pool = createFakeRelayPool();
    let verified = 0;
    const browser = await nodeDiscovery(pool, 44, "http://10.0.0.44:8787", {
      announcers: ["node_named"],
      _decodeAnnouncement: async () => {
        verified += 1;
        return { ok: false, error: { code: "INVALID_SIGNATURE", message: "test" } };
      },
    });
    const iterator = browser.discovery.browse()[Symbol.asyncIterator]();
    const nowMs = Date.now();

    await Promise.all(
      Array.from({ length: 300 }, (_, index) =>
        pool.publish(
          [RELAY_A],
          finalizeEvent(
            {
              kind: MESH_NOSTR_KIND,
              created_at: Math.floor(nowMs / 1000),
              tags: [["d", MESH_NOSTR_D_TAG]],
              content: JSON.stringify({ nodeId: `node_stranger_${index}` }),
            },
            generateSecretKey(),
          ),
        ),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(verified).toBe(0);

    await iterator.return?.();
    await browser.discovery.close();
  });
});

describe("close()", () => {
  it("destroys the relay pool and drops open subscriptions", async () => {
    const pool = createFakeRelayPool();
    const { discovery } = await nodeDiscovery(pool, 41, "http://10.0.0.20:8787");

    await discovery.advertise();
    const pending = discovery.browse()[Symbol.asyncIterator]().next();
    await discovery.close();

    // close() must terminate a signal-less browse, not leave it hanging.
    await expect(pending).resolves.toMatchObject({ done: true });

    expect(pool.destroyed).toBe(true);
    expect(pool.openSubscriptions).toBe(0);
  });

  it("is idempotent and safe before advertise", async () => {
    const pool = createFakeRelayPool();
    const { discovery } = await nodeDiscovery(pool, 42, "http://10.0.0.21:8787");

    await expect(discovery.close()).resolves.toBeUndefined();
    await expect(discovery.close()).resolves.toBeUndefined();
  });
});

/**
 * Live relays are third-party infrastructure: they rate-limit, restrict kinds,
 * and go away. Nothing in CI depends on one.
 */
describe.skipIf(process.env["MESH_NOSTR_LIVE"] !== "1")(
  "live relays (MESH_NOSTR_LIVE=1)",
  () => {
    const relays = (process.env["MESH_NOSTR_RELAYS"] ?? "wss://relay.damus.io,wss://nos.lol")
      .split(",")
      .map((relay) => relay.trim())
      .filter((relay) => relay.length > 0);

    it("publishes to a real relay and reads the announcement back", async () => {
      const identity = await createIdentityFromSeed(
        new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`live-${Date.now()}`))),
      );
      const nodeId = await identity.getNodeId();
      const advertiser = createNostrDiscovery({
        relays,
        nodeId,
        baseUrl: "http://127.0.0.1:18787",
        identity,
        ttlMs: 120_000,
      });
      const browser = createNostrDiscovery({
        relays,
        nodeId: "node_live_browser",
        baseUrl: "http://127.0.0.1:18788",
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        await advertiser.advertise();

        const found: DiscoveredPeer[] = [];
        for await (const peer of browser.browse(controller.signal)) {
          found.push(peer);
          if (found.some((candidate) => candidate.nodeId === nodeId)) break;
        }

        expect(found.some((candidate) => candidate.nodeId === nodeId)).toBe(true);
      } finally {
        clearTimeout(timer);
        controller.abort();
        await advertiser.close();
        await browser.close();
      }
    }, 30_000);
  },
);

describe("nodeId precedence", () => {
  it("derives the announced nodeId from the identity when nodeId is omitted", async () => {
    const pool = createFakeRelayPool();
    const identity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 71),
    );
    const discovery = createNostrDiscovery({
      relays: [RELAY_A],
      baseUrl: "http://10.0.0.71:8787",
      identity,
      _pool: pool,
    });

    await discovery.advertise();

    const published = pool.accepted.at(-1)!;
    expect(JSON.parse(published.content).nodeId).toBe(await identity.getNodeId());
    await discovery.close();
  });

  it("refuses a nodeId that disagrees with the signing identity", async () => {
    const pool = createFakeRelayPool();
    const discovery = createNostrDiscovery({
      relays: [RELAY_A],
      nodeId: "node_someone_else",
      baseUrl: "http://10.0.0.72:8787",
      identity: await createIdentityFromSeed(
        Uint8Array.from({ length: 32 }, (_, index) => index + 72),
      ),
      _pool: pool,
    });

    await expect(discovery.advertise()).rejects.toThrow(/does not match the identity/);
    await discovery.close();
  });
});

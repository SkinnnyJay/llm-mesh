/**
 * M7 multi-host gate — the discovery paths across networks that cannot see
 * each other (ADR 0010).
 *
 * The always-on half proves the piece the topology is built out of: the
 * in-compose Nostr relay, driven by the real adapter over a real websocket.
 * Every other Nostr test in this repo swaps the socket for an in-memory pool
 * (`fake-relay-pool.ts`), so without this one the wire itself is unproven.
 *
 * The gated half needs Docker. `scripts/prove-m7-multihost.sh` builds the
 * topology, runs the scenarios, and writes the evidence; this file asserts on
 * that evidence, so the orchestration lives in one place and the claims are
 * checked in a test:
 *
 *   M0: the gateway cannot dial the worker at all — without this, none of the
 *       paths below prove anything about crossing a boundary
 *   M1: relay path — chat succeeds through a circuit; the worker owns the
 *       session and the gateway does not re-issue any cached checkpoint
 *   M2: DHT path — the gateway is given a peer id and a bootstrap peer, never
 *       a worker address, and work still lands on the worker
 *   M3: Nostr path — the gateway starts with no peers, learns one from a relay
 *       inside the topology, executes there, and still refuses it private work
 *   M4: negative — the same DHT query with no bootstrap peer reaches nobody
 *
 * Run with: MESH_MULTIHOST_LIVE=1 npm test  (or ./scripts/prove-m7-multihost.sh)
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error — the relay mock is plain JS so it can run as a container command
import { startNostrRelayMock } from "../../scripts/nostr-relay-mock.mjs";
import { chat, NodeRejectedError } from "../../apps/mesh-client/src/index.js";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// ---------------------------------------------------------------------------
// Always on: the relay mock, over a real socket
// ---------------------------------------------------------------------------

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const relays: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.stop();
  while (relays.length > 0) await relays.pop()!.close();
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `mesh-m7mh-${label}-`));
  dataDirs.push(dir);
  return dir;
}

async function start(options: Parameters<typeof startNode>[0]): Promise<RunningNode> {
  const node = await startNode(options);
  running.push(node);
  return node;
}

async function peerCount(baseUrl: string): Promise<number> {
  const stats = (await (await fetch(`${baseUrl}/v1/stats`)).json()) as { peerCount: number };
  return stats.peerCount;
}

describe("M7 multi-host gate — the in-compose nostr relay", () => {
  it("carries a real announcement over a real websocket, and work follows it", { timeout: 60_000 }, async () => {
    const relay = startNostrRelayMock({ host: "127.0.0.1", port: 0 }) as {
      listen(): Promise<string>;
      storedEvents(): unknown[];
      close(): Promise<void>;
    };
    const relayUrl = await relay.listen();
    relays.push(relay);

    const workerDir = await tempDir("worker");
    const worker = await start({ port: 0, dataDir: workerDir, nostrRelays: [relayUrl], nostr: true });

    // The relay accepted a signed event, so the socket, the framing, and the
    // signature check all held — none of which the in-memory pool exercises.
    expect(worker.nostrRelaysAccepted).toEqual([relayUrl]);
    expect(relay.storedEvents()).toHaveLength(1);

    const gateway = await start({
      port: 0,
      dataDir: await tempDir("gateway"),
      nostrRelays: [relayUrl],
      nostrPeers: true,
      nostrPeersTimeoutMs: 5_000,
    });
    expect(await peerCount(gateway.baseUrl)).toBe(1);

    const sessionId = `m7mh-${randomUUID()}`;
    await expect(
      chat({ url: gateway.baseUrl, message: "PING!", sessionId }),
    ).resolves.toBe("PONG!");

    // Discovered is public, whatever the relay carried.
    await expect(
      chat({ url: gateway.baseUrl, message: "secret", private: true }),
    ).rejects.toThrow(NodeRejectedError);
  });
});

// ---------------------------------------------------------------------------
// Gated: the compose topology
// ---------------------------------------------------------------------------

interface ScenarioReport {
  topology: {
    workerNodeId: string;
    workerPeerId: string;
    workerDirectAddress: string;
    workerRelayedAddress: string;
    relayAddress: string;
    relayCanDialWorkerDirectly: boolean;
    gatewayDirectDial: string;
    gatewayCanDialWorkerDirectly: boolean;
  };
  scenarios: {
    relay: {
      answer: string;
      prompt: string;
      sessionIssuerNodeId: string;
      gatewaySessionIssuerNodeId: string;
    };
    dht: { answer: string; prompt: string; sessionIssuerNodeId: string };
    nostr: {
      answer: string;
      prompt: string;
      sessionIssuerNodeId: string;
      peerCount: number;
      privateWorkRefused: boolean;
    };
    dhtWithoutBootstrap: { chatRefused: boolean; sessionIssuerNodeId: string };
    relayLimit: {
      relayDataLimitBytes: number;
      underLimitOk: boolean;
      overLimitReset: boolean;
      overLimitBytesDelivered: number;
    };
  };
}

const live = process.env["MESH_MULTIHOST_LIVE"] === "1";

/** A daemon that is not running is a skip, not a failure (the plan's rule). */
function dockerReachable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!live || !dockerReachable())(
  "M7 multi-host gate — split networks (MESH_MULTIHOST_LIVE=1)",
  () => {
    let report: ScenarioReport;

    // Reuses a report from an earlier run when one is pointed at, so an
    // operator can run the script once and assert on it repeatedly.
    beforeAll(() => {
      const reportPath =
        process.env["MESH_MULTIHOST_REPORT"] ??
        path.join(REPO_ROOT, "tmp/m7-multihost-report.json");
      if (process.env["MESH_MULTIHOST_REPORT"] === undefined || !existsSync(reportPath)) {
        execFileSync("bash", [path.join(REPO_ROOT, "scripts/prove-m7-multihost.sh")], {
          cwd: REPO_ROOT,
          stdio: "inherit",
          env: { ...process.env, MESH_MULTIHOST_REPORT: reportPath },
        });
      }
      report = JSON.parse(readFileSync(reportPath, "utf8")) as ScenarioReport;
    }, 1_800_000);

    it("M0: the gateway cannot dial the worker directly", () => {
      const { topology } = report;
      // Measured verdicts from the script — not literals. Positive control
      // first: the dual-homed relay must reach the pinned worker port.
      expect(topology.relayCanDialWorkerDirectly).toBe(true);
      expect(topology.gatewayDirectDial).toBe("UNREACHABLE");
      expect(topology.gatewayCanDialWorkerDirectly).toBe(false);
      expect(topology.workerDirectAddress).toMatch(/^\/ip4\/172\.31\.10\.10\/tcp\/4101\/p2p\//);
      expect(topology.workerRelayedAddress).toMatch(
        /^\/dns4\/relay\/tcp\/4001\/p2p\/.+\/p2p-circuit\/p2p\/.+$/,
      );
    });

    it("M1: work crosses the boundary over a circuit relay, and the worker owns it", () => {
      const { relay } = report.scenarios;
      expect(relay.answer).toBe(relay.prompt);
      expect(relay.sessionIssuerNodeId).toBe(report.topology.workerNodeId);
      // Forwarding may cache the worker-signed checkpoint for resume; it must
      // not re-issue. "none" is also fine — gateway-as-issuer is the failure.
      expect([report.topology.workerNodeId, "none"]).toContain(
        relay.gatewaySessionIssuerNodeId,
      );
    });

    it("M2: a peer id plus a bootstrap peer is enough to route work across networks", () => {
      const { dht } = report.scenarios;
      expect(dht.answer).toBe(dht.prompt);
      expect(dht.sessionIssuerNodeId).toBe(report.topology.workerNodeId);
    });

    it("M3: a peer learned from a relay executes real work and still gets no private work", () => {
      const { nostr } = report.scenarios;
      expect(nostr.peerCount).toBeGreaterThanOrEqual(1);
      expect(nostr.answer).toBe(nostr.prompt);
      expect(nostr.sessionIssuerNodeId).toBe(report.topology.workerNodeId);
      expect(nostr.privateWorkRefused).toBe(true);
    });

    it("M4: without a bootstrap peer the DHT reaches nobody", () => {
      const { dhtWithoutBootstrap } = report.scenarios;
      expect(dhtWithoutBootstrap.chatRefused).toBe(true);
      // Nothing ran on the worker under that session id either.
      expect(dhtWithoutBootstrap.sessionIssuerNodeId).toBe("none");
    });

    it("M5: a tight relay hop budget resets an over-limit stream (does not truncate)", () => {
      const { relayLimit } = report.scenarios;
      expect(relayLimit.underLimitOk).toBe(true);
      expect(relayLimit.overLimitReset).toBe(true);
      expect(relayLimit.relayDataLimitBytes).toBe(4096);
      expect(relayLimit.overLimitBytesDelivered).toBeLessThan(8000);
    });
  },
);

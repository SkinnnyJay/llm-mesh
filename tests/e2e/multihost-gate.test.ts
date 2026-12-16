import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { chat, NodeRejectedError } from "../../apps/mesh-client/src/index.js";
import { type RunningNode, startNode } from "../../apps/mesh-node/src/start.js";
// @ts-expect-error — the relay mock is plain JS so it can run as a container command
import { startNostrRelayMock } from "../../scripts/nostr-relay-mock.mjs";
import { defined } from "../support/defined.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const relays: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (running.length > 0) await defined(running.pop()).stop();
  while (relays.length > 0) await defined(relays.pop()).close();
  while (dataDirs.length > 0) {
    await rm(defined(dataDirs.pop()), { recursive: true, force: true });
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

describe("multi-host gate — the in-compose nostr relay", () => {
  it("carries a real announcement over a real websocket, and work follows it", {
    timeout: 60_000,
  }, async () => {
    const relay = startNostrRelayMock({ host: "127.0.0.1", port: 0 }) as {
      listen(): Promise<string>;
      storedEvents(): unknown[];
      close(): Promise<void>;
    };
    const relayUrl = await relay.listen();
    relays.push(relay);

    const workerDir = await tempDir("worker");
    const worker = await start({
      port: 0,
      dataDir: workerDir,
      nostrRelays: [relayUrl],
      nostr: true,
    });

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
    await expect(chat({ url: gateway.baseUrl, message: "PING!", sessionId })).resolves.toBe(
      "PONG!",
    );

    await expect(chat({ url: gateway.baseUrl, message: "secret", private: true })).rejects.toThrow(
      NodeRejectedError,
    );
  });
});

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

const live = process.env.MESH_MULTIHOST_LIVE === "1";

function dockerReachable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!live || !dockerReachable())(
  "multi-host gate — split networks (MESH_MULTIHOST_LIVE=1)",
  () => {
    let report: ScenarioReport;

    beforeAll(() => {
      const reportPath =
        process.env.MESH_MULTIHOST_REPORT ?? path.join(REPO_ROOT, "tmp/multihost-report.json");
      if (process.env.MESH_MULTIHOST_REPORT === undefined || !existsSync(reportPath)) {
        execFileSync("bash", [path.join(REPO_ROOT, "scripts/prove-multihost.sh")], {
          cwd: REPO_ROOT,
          stdio: "inherit",
          env: { ...process.env, MESH_MULTIHOST_REPORT: reportPath },
        });
      }
      report = JSON.parse(readFileSync(reportPath, "utf8")) as ScenarioReport;
    }, 1_800_000);

    it("the gateway cannot dial the worker directly", () => {
      const { topology } = report;
      expect(topology.relayCanDialWorkerDirectly).toBe(true);
      expect(topology.gatewayDirectDial).toBe("UNREACHABLE");
      expect(topology.gatewayCanDialWorkerDirectly).toBe(false);
      expect(topology.workerDirectAddress).toMatch(/^\/ip4\/172\.31\.10\.10\/tcp\/4101\/p2p\//);
      expect(topology.workerRelayedAddress).toMatch(
        /^\/dns4\/relay\/tcp\/4001\/p2p\/.+\/p2p-circuit\/p2p\/.+$/,
      );
    });

    it("work crosses the boundary over a circuit relay, and the worker owns it", () => {
      const { relay } = report.scenarios;
      expect(relay.answer).toBe(relay.prompt);
      expect(relay.sessionIssuerNodeId).toBe(report.topology.workerNodeId);
      expect([report.topology.workerNodeId, "none"]).toContain(relay.gatewaySessionIssuerNodeId);
    });

    it("a peer id plus a bootstrap peer is enough to route work across networks", () => {
      const { dht } = report.scenarios;
      expect(dht.answer).toBe(dht.prompt);
      expect(dht.sessionIssuerNodeId).toBe(report.topology.workerNodeId);
    });

    it("a peer learned from a relay executes real work and still gets no private work", () => {
      const { nostr } = report.scenarios;
      expect(nostr.peerCount).toBeGreaterThanOrEqual(1);
      expect(nostr.answer).toBe(nostr.prompt);
      expect(nostr.sessionIssuerNodeId).toBe(report.topology.workerNodeId);
      expect(nostr.privateWorkRefused).toBe(true);
    });

    it("without a bootstrap peer the DHT reaches nobody", () => {
      const { dhtWithoutBootstrap } = report.scenarios;
      expect(dhtWithoutBootstrap.chatRefused).toBe(true);
      expect(dhtWithoutBootstrap.sessionIssuerNodeId).toBe("none");
    });

    it("a tight relay hop budget resets an over-limit stream (does not truncate)", () => {
      const { relayLimit } = report.scenarios;
      expect(relayLimit.underLimitOk).toBe(true);
      expect(relayLimit.overLimitReset).toBe(true);
      expect(relayLimit.relayDataLimitBytes).toBe(4096);
      expect(relayLimit.overLimitBytesDelivered).toBeLessThan(8000);
    });
  },
);

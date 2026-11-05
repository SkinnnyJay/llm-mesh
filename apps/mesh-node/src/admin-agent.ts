/**
 * What one running node tells the admin console about itself, and the few
 * things the console may change on it without a restart (ADR 0027).
 */
import { readdir } from "node:fs/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type {
  AgentHandle,
  AgentHealth,
  AgentSummary,
  ConfigEntry,
  ExecutorHealth,
  LiveSettings,
  LiveSettingsPatch,
} from "@mesh/admin-http";
import type { RingLogger } from "@mesh/logging";
import {
  applyRetention,
  createMetricsRecorder,
  type Gauge,
  type MetricsRecorder,
  type MetricsStore,
  type PriceTable,
  type RetentionPolicy,
} from "@mesh/metrics";
import type { InProcessNode } from "@mesh/node-core";
import type { HttpPeerTransport } from "@mesh/transport-http";

/** How often old minute rollups are folded into compressed chunks. */
const RETENTION_INTERVAL_MS = 60 * 60 * 1_000;
const PROBE_TIMEOUT_MS = 2_000;
const NODE_ID = /^node_[0-9a-f]{32}$/;

export interface AgentHandleOptions {
  nodeId: string;
  name: string;
  version: string;
  startedAtMs: number;
  transport: string;
  executors: readonly { kind: string; model?: string }[];
  ollamaUrl: string;
  peers: readonly { baseUrl: string; trustProfile: string }[];
  store: MetricsStore;
  prices: () => PriceTable;
  retention: RetentionPolicy;
  ring: RingLogger;
  config: readonly ConfigEntry[];
  replayCount: () => Promise<number>;
  storeBytes: () => number;
  grantExpiresAtMs?: number;
  /** The connection caps the transport started with. */
  connections: { maxConnectionsPerAddress: number; maxConnections: number; trustedProxies: readonly string[] };
  onRecordError: (error: unknown) => void;
  fetch?: typeof globalThis.fetch;
}

/** The handle, plus what startNode needs to wire it up and tear it down. */
export interface NodeAgent {
  readonly handle: AgentHandle;
  readonly recorder: MetricsRecorder;
  /** Called once the node and transport exist, before the first request. */
  attach(node: InProcessNode, http: HttpPeerTransport | null, baseUrl: string): void;
  close(): Promise<void>;
}

export function createNodeAgent(options: AgentHandleOptions): NodeAgent {
  const recorder = createMetricsRecorder({
    store: options.store,
    prices: options.prices,
    onError: options.onRecordError,
  });
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  const fetchImpl = options.fetch ?? globalThis.fetch;

  let node: InProcessNode | null = null;
  let http: HttpPeerTransport | null = null;
  let baseUrl = "";
  // Connection caps live in the transport; it does not report them back until
  // it is listening, so the console's view of them is kept here.
  const connectionSettings: Pick<
    LiveSettings,
    "maxConnectionsPerAddress" | "maxConnections" | "trustedProxies"
  > = {
    maxConnectionsPerAddress: options.connections.maxConnectionsPerAddress,
    maxConnections: options.connections.maxConnections,
    trustedProxies: [...options.connections.trustedProxies],
  };

  const retentionTimer = setInterval(() => {
    void applyRetention(options.store, Date.now(), options.retention).catch(options.onRecordError);
  }, RETENTION_INTERVAL_MS);
  retentionTimer.unref();
  // Once at startup too, so a node that was off for a week compacts on boot.
  void applyRetention(options.store, Date.now(), options.retention).catch(options.onRecordError);

  const requireNode = (): InProcessNode => {
    if (node === null) throw new Error("the node has not started yet");
    return node;
  };

  const settings = (): LiveSettings => {
    const limits = requireNode().limits();
    const stats = http?.stats();
    return {
      maxConcurrentPerSender: limits.maxConcurrentPerSender,
      maxRequestsPerMinutePerSender: limits.maxRequestsPerMinutePerSender,
      deniedSenders: [...limits.deniedSenders],
      maxConnectionsPerAddress: stats?.connections.maxConnectionsPerAddress ?? connectionSettings.maxConnectionsPerAddress,
      maxConnections: stats?.connections.maxConnections ?? connectionSettings.maxConnections,
      trustedProxies: [...connectionSettings.trustedProxies],
    };
  };

  const ollamaHealth = async (): Promise<ExecutorHealth> => {
    const get = async (path: string) => {
      const response = await fetchImpl(`${options.ollamaUrl.replace(/\/+$/, "")}${path}`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`${path} answered ${response.status}`);
      return (await response.json()) as { models?: { name?: string }[] };
    };
    try {
      const [tags, ps] = await Promise.all([get("/api/tags"), get("/api/ps")]);
      const names = (list: { name?: string }[] | undefined) =>
        (list ?? []).flatMap((model) => (typeof model.name === "string" ? [model.name] : []));
      return { kind: "ollama", reachable: true, models: names(tags.models), loaded: names(ps.models) };
    } catch (error) {
      return { kind: "ollama", reachable: false, detail: (error as Error).message };
    }
  };

  const handle: AgentHandle = {
    recorder,
    summary(): AgentSummary {
      const model = options.executors.find((entry) => entry.model !== undefined)?.model;
      return {
        id: options.nodeId,
        name: options.name,
        status: node === null ? "starting" : "running",
        managed: false,
        location: "local",
        nodeId: options.nodeId,
        ...(baseUrl === "" ? {} : { baseUrl }),
        executors: options.executors.map((entry) => entry.kind),
        ...(model === undefined ? {} : { model }),
        startedAtMs: options.startedAtMs,
      };
    },
    async health(): Promise<AgentHealth> {
      const current = requireNode();
      const stats = current.stats();
      const memory = process.memoryUsage();
      const executors = await Promise.all(
        options.executors.map((entry) =>
          entry.kind === "ollama" ? ollamaHealth() : Promise.resolve<ExecutorHealth>({ kind: entry.kind }),
        ),
      );
      const httpStats = http?.stats() ?? null;
      const openFds = await countOpenFds();
      return {
        nodeId: options.nodeId,
        version: options.version,
        uptimeMs: Date.now() - options.startedAtMs,
        transport: options.transport,
        executors,
        peers: options.peers.map((peer) => ({ baseUrl: peer.baseUrl, trustProfile: peer.trustProfile })),
        ...(httpStats === null
          ? {}
          : { executions: httpStats.executions, connections: httpStats.connections }),
        memory: {
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          heapTotalBytes: memory.heapTotal,
          eventLoopDelayP99Ms: Number.isFinite(loopDelay.percentile(99))
            ? loopDelay.percentile(99) / 1e6
            : 0,
          cachedSessions: stats.cachedSessions,
          cachedRequests: stats.cachedRequests,
          inFlight: stats.inFlight,
          replayEntries: await options.replayCount(),
          storeBytes: options.storeBytes(),
          ...(openFds === undefined ? {} : { openFds }),
        },
        ...(options.grantExpiresAtMs === undefined ? {} : { grant: { expiresAtMs: options.grantExpiresAtMs } }),
        attestation: { ok: true, detail: "software attestation: a signed claim, not a measurement" },
      };
    },
    settings,
    updateSettings(patch: LiveSettingsPatch): LiveSettings {
      const current = requireNode();
      const badDeny = patch.deniedSenders?.find((sender) => !NODE_ID.test(sender));
      if (badDeny !== undefined) {
        throw new TypeError(`deniedSenders: "${badDeny}" is not a node id ("node_" + 32 hex chars)`);
      }
      // All or nothing: a bad value anywhere leaves every limit as it was, so
      // the API's 400 is true and nothing unaudited stays applied.
      const beforeLimits = current.limits();
      const beforeConnections = { ...connectionSettings, trustedProxies: [...connectionSettings.trustedProxies] };
      try {
        current.setLimits({
          ...(patch.maxConcurrentPerSender === undefined ? {} : { maxConcurrentPerSender: patch.maxConcurrentPerSender }),
          ...(patch.maxRequestsPerMinutePerSender === undefined
            ? {}
            : { maxRequestsPerMinutePerSender: patch.maxRequestsPerMinutePerSender }),
          ...(patch.deniedSenders === undefined ? {} : { deniedSenders: patch.deniedSenders }),
        });
        const touchesConnections =
          patch.maxConnections !== undefined ||
          patch.maxConnectionsPerAddress !== undefined ||
          patch.trustedProxies !== undefined;
        if (touchesConnections) {
          const before = settings();
          const next = {
            maxConnectionsPerAddress: patch.maxConnectionsPerAddress ?? before.maxConnectionsPerAddress,
            maxConnections: patch.maxConnections ?? before.maxConnections,
            trustedProxies: patch.trustedProxies ?? before.trustedProxies,
          };
          http?.setConnectionLimits({
            maxConnectionsPerAddress: next.maxConnectionsPerAddress,
            maxConnections: next.maxConnections,
            uncappedAddresses: next.trustedProxies,
          });
          Object.assign(connectionSettings, next);
        }
      } catch (error) {
        current.setLimits({ ...beforeLimits, deniedSenders: [...beforeLimits.deniedSenders] });
        http?.setConnectionLimits({
          maxConnectionsPerAddress: beforeConnections.maxConnectionsPerAddress,
          maxConnections: beforeConnections.maxConnections,
          uncappedAddresses: beforeConnections.trustedProxies,
        });
        Object.assign(connectionSettings, beforeConnections);
        throw error;
      }
      return settings();
    },
    config: () => [...options.config],
    logs: (limit) => options.ring.entries().slice(-limit).reverse(),
    gauges(): Gauge[] {
      const stats = node?.stats();
      const httpStats = http?.stats() ?? null;
      const gauges: Gauge[] = [
        { name: "mesh_in_flight", help: "Requests running on this node now.", value: stats?.inFlight ?? 0 },
        { name: "mesh_cached_sessions", help: "Sessions held in memory.", value: stats?.cachedSessions ?? 0 },
        { name: "mesh_process_rss_bytes", help: "Resident memory of the node process.", value: process.memoryUsage.rss() },
      ];
      if (httpStats !== null) {
        gauges.push(
          { name: "mesh_open_connections", help: "Sockets open on the http listener.", value: httpStats.connections.open },
          { name: "mesh_active_executions", help: "Executions the http listener is serving.", value: httpStats.executions.active },
        );
      }
      return gauges;
    },
  };

  return {
    handle,
    recorder,
    attach(attachedNode, attachedHttp, attachedBaseUrl) {
      node = attachedNode;
      http = attachedHttp;
      baseUrl = attachedBaseUrl;
    },
    async close() {
      clearInterval(retentionTimer);
      loopDelay.disable();
      await recorder.flush();
    },
  };
}

async function countOpenFds(): Promise<number | undefined> {
  for (const dir of ["/proc/self/fd", "/dev/fd"]) {
    try {
      return (await readdir(dir)).length;
    } catch {
      // Not this platform's way of listing them.
    }
  }
  return undefined;
}

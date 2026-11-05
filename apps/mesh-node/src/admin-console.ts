/**
 * Starts the admin console beside a running node: the API, the built web app,
 * and a supervisor for agents created from it (ADR 0027). The supervisor runs
 * each agent as another in-process node with its own identity and data
 * directory, so each is a separate peer a desktop app can talk to.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentSpecSchema,
  type AdminServer,
  type AgentHandle,
  type AgentSpec,
  type AgentSummary,
  type AgentSupervisor,
  type LiveSettings,
  type LiveSettingsPatch,
  type PriceBook,
  startAdminServer,
} from "@mesh/admin-http";
import type { MeshLogger } from "@mesh/logging";
import { createSqliteMetricsStore, type SqliteMetricsStore } from "@mesh/session-sqlite";
import {
  createMemoryMetricsStore,
  createMetricsRecorder,
  DOCUMENT_KEYS,
  PriceTableSchema,
  type MetricsStore,
  type PriceTable,
  type RetentionPolicy,
} from "@mesh/metrics";
import { z } from "zod";
import type { AdminConfig } from "./admin-config.js";
import { isLoopback } from "./addresses.js";
import type { RunningNode } from "./start.js";
import type { StartNodeOptions } from "./options.js";

/** Prices live in the host's store; agents read the cached copy per request. */
export interface PriceCache extends PriceBook {
  load(store: MetricsStore): Promise<void>;
}

export function createPriceCache(): PriceCache {
  let table: PriceTable = {};
  return {
    get: () => table,
    set: (next) => {
      table = next;
    },
    async load(store) {
      const parsed = PriceTableSchema.safeParse(await store.getDocument(DOCUMENT_KEYS.prices));
      if (parsed.success) table = parsed.data;
    },
  };
}

class StatusError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

const settingsKey = (id: string) => `${DOCUMENT_KEYS.settings}:${id}`;

/**
 * Settings changed from the console outlive a restart: the keys an operator
 * changed, and only those, are saved to the host's store and applied again
 * when the agent starts. A setting never touched in the console keeps
 * following its flag, env var or config file.
 */
async function persistentSettings(
  handle: AgentHandle,
  id: string,
  store: MetricsStore,
  logger: MeshLogger,
): Promise<AgentHandle> {
  const stored = await store.getDocument(settingsKey(id));
  let saved: LiveSettingsPatch = stored !== null && typeof stored === "object" ? (stored as LiveSettingsPatch) : {};
  if (Object.keys(saved).length > 0) {
    try {
      handle.updateSettings(saved);
    } catch (error) {
      logger.warn({ event: "admin.settings_restore_failed", reason: (error as Error).message });
    }
  }
  return {
    ...handle,
    summary: () => handle.summary(),
    updateSettings(patch): LiveSettings {
      const next = handle.updateSettings(patch);
      const changed = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
      saved = { ...saved, ...changed };
      void store.putDocument(settingsKey(id), saved).catch((error: unknown) => {
        logger.warn({ event: "admin.settings_save_failed", reason: (error as Error).message });
      });
      return next;
    },
  };
}

const StoredSpecsSchema = z.array(
  z.object({ id: z.string().regex(/^agent-[0-9a-f]{8}$/), spec: z.record(z.string(), z.unknown()) }),
);

interface ManagedAgent {
  id: string;
  spec: AgentSpec;
  running: RunningNode | null;
  handle: AgentHandle | null;
  status: AgentSummary["status"];
  error?: string;
  /**
   * What the console sees while the agent is not running: its history, read
   * from its own store, and a 409 for anything that needs the live node.
   */
  idle: AgentHandle;
  idleStore: SqliteMetricsStore | null;
  /** Every lifecycle change runs after the one before it, never beside it. */
  queue: Promise<unknown>;
}

export interface SupervisorOptions {
  dataDir: string;
  store: MetricsStore;
  logger: MeshLogger;
  allowCliAgent: boolean;
  /** Starts one child node. startNode in production; a fake in tests. */
  startChild: (options: StartNodeOptions) => Promise<RunningNode>;
  childDefaults: Pick<StartNodeOptions, "ollamaUrl" | "model" | "version"> & {
    retention: RetentionPolicy;
    prices: () => PriceTable;
  };
}

export interface Supervisor extends AgentSupervisor {
  handles(): AgentHandle[];
  /** Starts every saved agent marked autostart. */
  restore(): Promise<void>;
  close(): Promise<void>;
}

export function createSupervisor(options: SupervisorOptions): Supervisor {
  const specsPath = path.join(options.dataDir, "agents.json");
  const agents = new Map<string, ManagedAgent>();

  const save = async () => {
    const body = JSON.stringify(
      [...agents.values()].map((agent) => ({ id: agent.id, spec: agent.spec })),
      null,
      2,
    );
    const temporary = `${specsPath}.tmp`;
    await writeFile(temporary, body, { mode: 0o600 });
    await rename(temporary, specsPath);
  };

  const summaryOf = (agent: ManagedAgent): AgentSummary => {
    const live = agent.running?.agent.summary();
    return {
      ...(live ?? { executors: [agent.spec.executor], location: "local" }),
      id: agent.id,
      name: agent.spec.name,
      status: agent.status,
      managed: true,
      location: "local",
      ...(agent.spec.model === undefined ? {} : { model: agent.spec.model }),
      ...(agent.error === undefined ? {} : { error: agent.error }),
    };
  };

  const agentDir = (agent: ManagedAgent) => path.join(options.dataDir, "agents", agent.id);

  const closeIdleStore = (agent: ManagedAgent) => {
    agent.idleStore?.close();
    agent.idleStore = null;
  };

  /** Points the idle handle at the agent's own store, so stopping it hides no history. */
  const resetIdle = (agent: ManagedAgent) => {
    closeIdleStore(agent);
    const file = path.join(agentDir(agent), "sessions.sqlite");
    agent.idleStore = existsSync(file) ? createSqliteMetricsStore(file) : null;
    agent.idle = idleHandle(agent, agent.idleStore ?? createMemoryMetricsStore());
  };

  const idleHandle = (agent: ManagedAgent, store: MetricsStore): AgentHandle => {
    const stopped = () => {
      throw new StatusError(409, `${agent.spec.name} is ${agent.status}`);
    };
    return {
      summary: () => summaryOf(agent),
      recorder: createMetricsRecorder({ store, recentLimit: 1 }),
      health: async () => stopped(),
      settings: stopped,
      updateSettings: stopped,
      config: () => specConfig(agent.spec),
      logs: () => [],
      gauges: () => [],
    };
  };

  const find = (id: string): ManagedAgent => {
    const agent = agents.get(id);
    if (agent === undefined) throw new StatusError(404, `no managed agent ${id}`);
    return agent;
  };

  const serially = <T>(agent: ManagedAgent, work: () => Promise<T>): Promise<T> => {
    const next = agent.queue.then(work, work);
    agent.queue = next.catch(() => undefined);
    return next;
  };

  const newAgent = (id: string, spec: AgentSpec): ManagedAgent => {
    const agent: ManagedAgent = {
      id,
      spec,
      running: null,
      handle: null,
      status: "stopped",
      idle: undefined as unknown as AgentHandle,
      idleStore: null,
      queue: Promise.resolve(),
    };
    resetIdle(agent);
    return agent;
  };

  const start = async (agent: ManagedAgent): Promise<AgentSummary> => {
    if (agent.running !== null || !agents.has(agent.id)) return summaryOf(agent);
    agent.status = "starting";
    delete agent.error;
    // The child opens this store itself; two handles on one file are not needed.
    closeIdleStore(agent);
    const dataDir = agentDir(agent);
    try {
      const running = await options.startChild({
        host: "127.0.0.1",
        port: 0,
        dataDir,
        executor: agent.spec.executor,
        ...(agent.spec.model === undefined
          ? options.childDefaults.model === undefined
            ? {}
            : { model: options.childDefaults.model }
          : { model: agent.spec.model }),
        ...(agent.spec.ollamaUrl === undefined
          ? options.childDefaults.ollamaUrl === undefined
            ? {}
            : { ollamaUrl: options.childDefaults.ollamaUrl }
          : { ollamaUrl: agent.spec.ollamaUrl }),
        peers: agent.spec.peers.map((baseUrl) => ({ baseUrl, trustProfile: agent.spec.trustProfile })),
        agentName: agent.spec.name,
        ...(options.childDefaults.version === undefined ? {} : { version: options.childDefaults.version }),
        retention: options.childDefaults.retention,
        prices: options.childDefaults.prices,
        configReport: specConfig(agent.spec),
      });
      agent.running = running;
      agent.handle = await persistentSettings(
        { ...running.agent, summary: () => summaryOf(agent) },
        agent.id,
        options.store,
        options.logger,
      );
      agent.status = "running";
      options.logger.info({ event: "admin.agent_started", agentId: agent.id, baseUrl: running.baseUrl });
    } catch (error) {
      agent.status = "error";
      agent.error = (error as Error).message;
      resetIdle(agent);
      options.logger.warn({ event: "admin.agent_start_failed", agentId: agent.id, reason: agent.error });
    }
    return summaryOf(agent);
  };

  const stop = async (agent: ManagedAgent): Promise<AgentSummary> => {
    const running = agent.running;
    agent.running = null;
    agent.handle = null;
    agent.status = "stopped";
    if (running !== null) await running.stop();
    resetIdle(agent);
    return summaryOf(agent);
  };

  return {
    allowedExecutors: () => ["fake", "ollama", ...(options.allowCliAgent ? ["cli-agent"] : [])],
    handles: () => [...agents.values()].map((agent) => agent.handle ?? agent.idle),
    async create(spec) {
      if (spec.executor === "cli-agent" && !options.allowCliAgent) {
        throw new StatusError(403, "set MESH_ADMIN_ALLOW_CLI_AGENT=1 to create cli-agent agents");
      }
      if ([...agents.values()].some((agent) => agent.spec.name === spec.name)) {
        throw new StatusError(409, `an agent named ${spec.name} exists`);
      }
      const id = `agent-${randomBytes(4).toString("hex")}`;
      const agent = newAgent(id, spec);
      agents.set(id, agent);
      await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
      await save();
      return spec.autostart ? serially(agent, () => start(agent)) : summaryOf(agent);
    },
    start: async (id) => {
      const agent = find(id);
      return serially(agent, () => start(agent));
    },
    stop: async (id) => {
      const agent = find(id);
      return serially(agent, () => stop(agent));
    },
    async restart(id) {
      const agent = find(id);
      return serially(agent, async () => {
        await stop(agent);
        return start(agent);
      });
    },
    async remove(id) {
      const agent = find(id);
      // Off the map first, so a start queued behind this one does nothing.
      agents.delete(id);
      await serially(agent, async () => {
        await stop(agent);
        closeIdleStore(agent);
      });
      await save();
      await options.store.putDocument(settingsKey(id), null);
      await rm(agentDir(agent), { recursive: true, force: true });
    },
    async restore() {
      let raw: string;
      try {
        raw = await readFile(specsPath, "utf8");
      } catch {
        return;
      }
      const parsed = StoredSpecsSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        options.logger.warn({ event: "admin.agents_file_invalid", reason: parsed.error.message });
        return;
      }
      for (const entry of parsed.data) {
        const spec = AgentSpecSchema.safeParse(entry.spec);
        if (!spec.success) continue;
        agents.set(entry.id, newAgent(entry.id, spec.data));
      }
      await Promise.all(
        [...agents.values()]
          .filter((agent) => agent.spec.autostart)
          .map((agent) => serially(agent, () => start(agent))),
      );
    },
    async close() {
      await Promise.all(
        [...agents.values()].map((agent) =>
          serially(agent, async () => {
            await stop(agent);
            closeIdleStore(agent);
          }).catch(() => undefined),
        ),
      );
    },
  };
}

function specConfig(spec: AgentSpec) {
  return Object.entries(spec).map(([key, value]) => ({ key, value, source: "options" as const }));
}

/** The built console beside this package, when the repo has built it. */
function defaultConsoleDir(): string | undefined {
  const candidate = fileURLToPath(new URL("../../mesh-admin/dist/", import.meta.url));
  return existsSync(path.join(candidate, "index.html")) ? candidate : undefined;
}

export interface AdminConsoleOptions {
  config: AdminConfig;
  host: RunningNode;
  dataDir: string;
  prices: PriceCache;
  logger: MeshLogger;
  tls?: { cert: Buffer; key: Buffer };
  childDefaults: SupervisorOptions["childDefaults"];
  startChild: SupervisorOptions["startChild"];
}

export interface AdminConsole {
  readonly baseUrl: string;
  close(): Promise<void>;
}

export async function startAdminConsole(options: AdminConsoleOptions): Promise<AdminConsole> {
  const { config } = options;
  // The console can change limits and start agents. Over cleartext beyond
  // loopback its password and cookie would cross the network readable.
  if (!isLoopback(config.host) && options.tls === undefined) {
    throw new Error(
      "refusing a non-loopback MESH_ADMIN_HOST without TLS; start the node with --tls-cert and --tls-key, or bind the console to 127.0.0.1",
    );
  }
  const store = options.host.agent.recorder.store;
  await options.prices.load(store);
  const host = await persistentSettings(options.host.agent, options.host.nodeId, store, options.logger);
  const supervisor = createSupervisor({
    dataDir: options.dataDir,
    store,
    logger: options.logger,
    allowCliAgent: config.allowCliAgent,
    startChild: options.startChild,
    childDefaults: options.childDefaults,
  });
  await supervisor.restore();
  const consoleDir = config.consoleDir ?? defaultConsoleDir();
  let server: AdminServer;
  try {
    server = await startAdminServer({
      host: config.host,
      port: config.port,
      password: config.password,
      backend: { agents: () => [host, ...supervisor.handles()], supervisor },
      documents: store,
      prices: options.prices,
      remoteTargets: config.targets,
      ...(consoleDir === undefined ? {} : { consoleDir }),
      ...(options.tls === undefined ? {} : { https: options.tls }),
      ...(config.traceUrlTemplate === undefined ? {} : { traceUrlTemplate: config.traceUrlTemplate }),
      // Who tried and how it went; the password tried is never passed here.
      onLogin: ({ address, outcome }) => {
        const entry = { event: "admin.login", source: address, reason: outcome };
        if (outcome === "ok") options.logger.info(entry);
        else options.logger.warn(entry);
      },
    });
  } catch (error) {
    await supervisor.close();
    throw error;
  }
  options.logger.info({ event: "admin.started", baseUrl: server.baseUrl });
  return {
    baseUrl: server.baseUrl,
    async close() {
      await server.close();
      await supervisor.close();
    },
  };
}

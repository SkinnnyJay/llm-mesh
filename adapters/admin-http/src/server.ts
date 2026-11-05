import {
  AlertRuleSchema,
  CustomMetricSchema,
  DimensionSchema,
  DOCUMENT_KEYS,
  evaluateAlert,
  MeasureSchema,
  MINUTE_MS,
  PriceTableSchema,
  readRollups,
  rebucket,
  RollupFilterSchema,
  renderPrometheus,
  series,
  summarize,
  top,
  type AlertRule,
  type AlertState,
  type CustomMetric,
  type InteractionRecord,
  type MetricsRecorder,
  type MetricsStore,
  type PriceTable,
  type RollupRow,
  type Series,
  type Summary,
} from "@mesh/metrics";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import {
  createAdminAuth,
  readCookie,
  SESSION_COOKIE,
  SESSION_TTL_MS,
} from "./auth.js";
import { createRemoteTarget, splitRemoteId, type RemoteTarget } from "./remote.js";
import { readStatic } from "./static.js";
import {
  AgentSpecSchema,
  LIVE_SETTING_KEYS,
  LiveSettingsSchema,
  RESTART_ONLY_SETTINGS,
  type AdminBackend,
  type AgentHandle,
  type AgentHealth,
  type AgentSummary,
  type LiveSettings,
  type RemoteTargetConfig,
} from "./types.js";

export interface PriceBook {
  get(): PriceTable;
  set(table: PriceTable): void;
}

export interface AdminServerOptions {
  host: string;
  port: number;
  /** `MESH_ADMIN_PASSWORD`. At least 12 characters. */
  password: string;
  backend: AdminBackend;
  /** Where prices, custom metrics, alerts and the audit log are kept: the host node's store. */
  documents: MetricsStore;
  prices: PriceBook;
  remoteTargets?: readonly RemoteTargetConfig[];
  /** The built console. Omitted, only the API is served. */
  consoleDir?: string;
  https?: { cert: Buffer | string; key: Buffer | string };
  clock?: () => number;
  fetch?: typeof globalThis.fetch;
  /** A link template for a request's trace, with `{requestId}` in it. */
  traceUrlTemplate?: string;
  /** How often live gauges are pushed to open consoles. */
  tickMs?: number;
  /**
   * Told about each login attempt, for the node's log. Carries the client
   * address and the outcome, never the password tried.
   */
  onLogin?: (attempt: { address: string; outcome: "ok" | "wrong-password" | "locked" }) => void;
}

export interface AdminServer {
  readonly baseUrl: string;
  close(): Promise<void>;
}

const WINDOWS: Record<string, { ms: number; stepMs: number }> = {
  "15m": { ms: 15 * MINUTE_MS, stepMs: MINUTE_MS },
  "1h": { ms: 60 * MINUTE_MS, stepMs: MINUTE_MS },
  "6h": { ms: 6 * 60 * MINUTE_MS, stepMs: 5 * MINUTE_MS },
  "24h": { ms: 24 * 60 * MINUTE_MS, stepMs: 15 * MINUTE_MS },
  "7d": { ms: 7 * 24 * 60 * MINUTE_MS, stepMs: 60 * MINUTE_MS },
  "30d": { ms: 30 * 24 * 60 * MINUTE_MS, stepMs: 6 * 60 * MINUTE_MS },
};
const WindowSchema = z.enum(Object.keys(WINDOWS) as [string, ...string[]]).default("1h");
/** An agent with a request inside this span counts as active. */
const ACTIVE_WINDOW_MS = 5 * MINUTE_MS;
const MAX_LIMIT = 1_000;
const RECENT_IN_OVERVIEW = 12;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const IntString = (fallback: number, max: number) =>
  z.coerce.number().int().min(1).max(max).default(fallback);

const RangeQuerySchema = z.object({
  from: z.coerce.number().int().nonnegative(),
  to: z.coerce.number().int().positive(),
  step: z.coerce.number().int().min(MINUTE_MS).optional(),
});

function filterFrom(query: Record<string, unknown>) {
  const raw: Record<string, unknown> = {};
  for (const key of ["model", "sender", "executor", "outcome", "refusal", "mode"]) {
    if (typeof query[key] === "string" && query[key] !== "") raw[key] = query[key];
  }
  return RollupFilterSchema.parse(raw);
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(400, result.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "));
  }
  return result.data;
}

export async function startAdminServer(options: AdminServerOptions): Promise<AdminServer> {
  const auth = createAdminAuth(options.password);
  const clock = options.clock ?? Date.now;
  const remotes = new Map<string, RemoteTarget>(
    (options.remoteTargets ?? []).map((target) => [
      target.name,
      createRemoteTarget(target, options.fetch),
    ]),
  );
  const secure = options.https !== undefined;
  const app = Fastify({
    bodyLimit: 256 * 1024,
    ...(options.https === undefined ? {} : { https: options.https }),
  });

  const isAuthed = (request: FastifyRequest): boolean => {
    const header = request.headers.authorization;
    if (header?.startsWith("Bearer ") === true) {
      const ok = auth.verify(header.slice("Bearer ".length));
      if (!ok) auth.failed(request.ip, clock());
      return ok;
    }
    return auth.validSession(readCookie(request.headers.cookie, SESSION_COOKIE), clock());
  };

  app.addHook("onRequest", async (request, reply) => {
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "DENY");
    reply.header(
      "content-security-policy",
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    );
    const url = request.url.split("?")[0] ?? "";
    if (!url.startsWith("/admin/v1/") || url === "/admin/v1/login") return;
    if (auth.locked(request.ip, clock())) {
      throw new HttpError(429, "too many failed attempts; wait a minute");
    }
    if (!isAuthed(request)) throw new HttpError(401, "log in first");
    if (request.method !== "GET" && request.method !== "HEAD") {
      // A cookie is sent with any cross-site form post, so a mutation must
      // come from this origin, as JSON a plain form cannot produce.
      const origin = request.headers.origin;
      if (origin !== undefined && new URL(origin).host !== request.headers.host) {
        throw new HttpError(403, "cross-origin request refused");
      }
      const hasBody = request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0";
      if (hasBody && request.headers["content-type"]?.startsWith("application/json") !== true) {
        throw new HttpError(415, "send JSON");
      }
    }
  });

  app.setErrorHandler((error: unknown, _request, reply) => {
    if (error instanceof HttpError) {
      void reply.code(error.status).send({ error: error.message });
      return;
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      void reply.code(status).send({ error: (error as Error).message });
      return;
    }
    void reply.code(500).send({ error: "internal error" });
  });

  const audit = async (action: string, target: string, before?: unknown, after?: unknown) => {
    await options.documents.appendAudit({
      atMs: clock(),
      actor: "admin",
      action,
      target,
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
    });
  };

  const localAgent = (id: string): AgentHandle => {
    const agent = options.backend.agents().find((candidate) => candidate.summary().id === id);
    if (agent === undefined) throw new HttpError(404, `no agent ${id}`);
    return agent;
  };

  const remoteFor = (id: string) => {
    const split = splitRemoteId(id);
    if (split === null) return null;
    const remote = remotes.get(split.target);
    if (remote === undefined) throw new HttpError(404, `no remote target ${split.target}`);
    return { remote, agentId: split.agentId };
  };

  /** Answers a request for a remote agent by asking its node; true when it did. */
  const proxied = async (request: FastifyRequest, reply: FastifyReply, id: string): Promise<boolean> => {
    const found = remoteFor(id);
    if (found === null) return false;
    // Whatever follows the id segment, however the client chose to encode the id.
    const afterPrefix = request.url.slice("/admin/v1/agents/".length);
    const cut = afterPrefix.search(/[/?]/);
    const rest = cut < 0 ? "" : afterPrefix.slice(cut);
    const path = `/agents/${encodeURIComponent(found.agentId)}${rest}`;
    try {
      const response = await found.remote.request(request.method, path, request.body ?? undefined);
      void reply.code(response.status).send(response.body);
    } catch (error) {
      void reply.code(502).send({ error: `remote ${found.remote.name}: ${(error as Error).message}` });
    }
    return true;
  };

  const allSummaries = async (): Promise<AgentSummary[]> => {
    const local = options.backend.agents().map((agent) => agent.summary());
    const remote = await Promise.all(
      [...remotes.values()].map(async (target) => {
        try {
          return await target.agents();
        } catch (error) {
          return [
            {
              id: `${target.name}~unreachable`,
              name: target.name,
              status: "error" as const,
              managed: false,
              location: target.name,
              executors: [],
              error: (error as Error).message,
            },
          ];
        }
      }),
    );
    // Names key the chart lines, so two nodes named after the same machine
    // would draw as one. A remote agent whose name is taken gets its target's.
    const taken = new Set<string>();
    return [...local, ...remote.flat()].map((summary) => {
      let name = summary.name;
      if (taken.has(name)) name = `${summary.name} @ ${summary.location}`;
      for (let n = 2; taken.has(name); n += 1) name = `${summary.name} @ ${summary.location} (${n})`;
      taken.add(name);
      return name === summary.name ? summary : { ...summary, name };
    });
  };

  /** Rollups for one agent, re-bucketed to `stepMs`, from wherever it runs. */
  const rowsFor = async (
    summary: AgentSummary,
    fromMs: number,
    toMs: number,
    stepMs: number,
  ): Promise<RollupRow[]> => {
    const found = remoteFor(summary.id);
    if (found === null) {
      const agent = localAgent(summary.id);
      await agent.recorder.flush();
      return rebucket(await readRollups(agent.recorder.store, fromMs, toMs), stepMs);
    }
    if (summary.status === "error") return [];
    try {
      const response = await found.remote.request(
        "GET",
        `/agents/${encodeURIComponent(found.agentId)}/rollups?from=${fromMs}&to=${toMs}&step=${stepMs}`,
      );
      return response.status === 200 && Array.isArray(response.body) ? (response.body as RollupRow[]) : [];
    } catch {
      // One slow remote leaves its agents empty on this page; it does not fail the page.
      return [];
    }
  };

  const windowOf = (query: unknown) => {
    const name = parse(z.object({ window: WindowSchema }).passthrough(), query).window;
    const { ms, stepMs } = WINDOWS[name]!;
    const toMs = Math.ceil((clock() + 1) / stepMs) * stepMs;
    return { name, fromMs: toMs - ms, toMs, stepMs };
  };

  /**
   * Every watched agent's rows, for views that add agents together. A request
   * a gateway forwarded to a peer this console also watches is in both nodes'
   * rollups: the gateway's, as routing, and the peer's, as the work it ran.
   * Those are left out of the gateway's rows here so it counts once, where it
   * ran. A request forwarded to a peer nobody here watches stays in, because
   * the gateway's record is the only one this console has.
   */
  const allRows = async (fromMs: number, toMs: number, stepMs: number) => {
    const summaries = await allSummaries();
    const watched = new Set(
      summaries.flatMap((summary) => (summary.baseUrl === undefined ? [] : [normalizeUrl(summary.baseUrl)])),
    );
    return Promise.all(
      summaries.map(async (summary) => {
        const all = await rowsFor(summary, fromMs, toMs, stepMs);
        const rows = all.filter((row) => !(row.dims.mode === "forwarded" && watched.has(normalizeUrl(row.dims.peer))));
        const forwardedToWatched = all.reduce((sum, row) => sum + row.count, 0) - rows.reduce((sum, row) => sum + row.count, 0);
        return { summary, rows, all, forwardedToWatched };
      }),
    );
  };

  // ── session ─────────────────────────────────────────────────────────────
  app.post("/admin/v1/login", async (request, reply) => {
    const now = clock();
    const report = (outcome: "ok" | "wrong-password" | "locked") => {
      try {
        options.onLogin?.({ address: request.ip, outcome });
      } catch {
        // Logging a login must never decide it.
      }
    };
    if (auth.locked(request.ip, now)) {
      report("locked");
      throw new HttpError(429, "too many failed attempts; wait a minute");
    }
    const body = parse(z.object({ password: z.string().max(1_024) }).strict(), request.body);
    if (!auth.verify(body.password)) {
      auth.failed(request.ip, now);
      report("wrong-password");
      throw new HttpError(401, "wrong password");
    }
    report("ok");
    const token = auth.startSession(now);
    void reply.header(
      "set-cookie",
      `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1_000}${secure ? "; Secure" : ""}`,
    );
    return { ok: true };
  });

  app.post("/admin/v1/logout", async (request, reply) => {
    auth.endSession(readCookie(request.headers.cookie, SESSION_COOKIE));
    void reply.header("set-cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return { ok: true };
  });

  app.get("/admin/v1/session", async () => ({
    authenticated: true,
    remoteTargets: [...remotes.keys()],
    allowedExecutors: options.backend.supervisor?.allowedExecutors() ?? [],
    traceUrlTemplate: options.traceUrlTemplate ?? null,
  }));

  // ── agents ──────────────────────────────────────────────────────────────
  app.get("/admin/v1/agents", async (request) => {
    const { scope } = parse(z.object({ scope: z.enum(["local", "all"]).default("all") }).passthrough(), request.query);
    return scope === "local" ? options.backend.agents().map((agent) => agent.summary()) : allSummaries();
  });

  const supervisor = () => {
    const found = options.backend.supervisor;
    if (found === undefined) throw new HttpError(404, "this node does not manage agents");
    return found;
  };

  app.post("/admin/v1/agents", async (request, reply) => {
    const spec = parse(AgentSpecSchema, request.body);
    const allowed = supervisor().allowedExecutors();
    if (!allowed.includes(spec.executor)) {
      throw new HttpError(403, `this host does not allow creating ${spec.executor} agents`);
    }
    const created = await supervisor().create(spec);
    syncAllStreams();
    await audit("agent.create", created.id, undefined, spec);
    void reply.code(201);
    return created;
  });

  for (const action of ["start", "stop", "restart"] as const) {
    app.post<{ Params: { id: string } }>(`/admin/v1/agents/:id/${action}`, async (request, reply) => {
      if (await proxied(request, reply, request.params.id)) return reply;
      const summary = await supervisor()[action](request.params.id);
      syncAllStreams();
      await audit(`agent.${action}`, request.params.id);
      return summary;
    });
  }

  app.delete<{ Params: { id: string } }>("/admin/v1/agents/:id", async (request, reply) => {
    if (await proxied(request, reply, request.params.id)) return reply;
    await supervisor().remove(request.params.id);
    await audit("agent.delete", request.params.id);
    void reply.code(204);
    return null;
  });

  // ── per-agent metrics ───────────────────────────────────────────────────
  app.get<{ Params: { id: string } }>("/admin/v1/agents/:id/rollups", async (request, reply) => {
    if (await proxied(request, reply, request.params.id)) return reply;
    const agent = localAgent(request.params.id);
    const { from, to, step } = parse(RangeQuerySchema, request.query);
    await agent.recorder.flush();
    const rows = await readRollups(agent.recorder.store, from, to);
    return step === undefined ? rows : rebucket(rows, step);
  });

  app.get<{ Params: { id: string } }>("/admin/v1/agents/:id/summary", async (request, reply) => {
    if (await proxied(request, reply, request.params.id)) return reply;
    const agent = localAgent(request.params.id);
    const window = windowOf(request.query);
    const rows = await rowsFor(agent.summary(), window.fromMs, window.toMs, window.stepMs);
    return { window: window.name, summary: summarize(rows, filterFrom(request.query as Record<string, unknown>)) };
  });

  app.get<{ Params: { id: string } }>("/admin/v1/agents/:id/series", async (request, reply) => {
    if (await proxied(request, reply, request.params.id)) return reply;
    const agent = localAgent(request.params.id);
    const window = windowOf(request.query);
    const query = parse(
      z.object({ measure: MeasureSchema.default("requests"), groupBy: DimensionSchema.optional() }).passthrough(),
      request.query,
    );
    const rows = await rowsFor(agent.summary(), window.fromMs, window.toMs, window.stepMs);
    return {
      window: window.name,
      stepMs: window.stepMs,
      series: series(rows, {
        fromMs: window.fromMs,
        toMs: window.toMs,
        stepMs: window.stepMs,
        measure: query.measure,
        filter: filterFrom(request.query as Record<string, unknown>),
        ...(query.groupBy === undefined ? {} : { groupBy: query.groupBy }),
      }),
    };
  });

  app.get<{ Params: { id: string } }>("/admin/v1/agents/:id/interactions", async (request, reply) => {
    if (await proxied(request, reply, request.params.id)) return reply;
    const agent = localAgent(request.params.id);
    const query = parse(
      z
        .object({
          limit: IntString(100, MAX_LIMIT),
          sender: z.string().max(200).optional(),
          model: z.string().max(200).optional(),
          outcome: z.string().max(100).optional(),
          executor: z.string().max(100).optional(),
          sessionId: z.string().max(200).optional(),
        })
        .passthrough(),
      request.query,
    );
    const { limit, ...filters } = query;
    const filter = Object.fromEntries(
      Object.entries(filters).filter(([key, value]) => value !== undefined && value !== "" && key !== "window"),
    );
    return agent.recorder.recent(limit, filter);
  });

  app.get<{ Params: { id: string; requestId: string } }>(
    "/admin/v1/agents/:id/interactions/:requestId",
    async (request, reply) => {
      if (await proxied(request, reply, request.params.id)) return reply;
      const record = localAgent(request.params.id).recorder.find(request.params.requestId);
      if (record === undefined) throw new HttpError(404, "not among the recent interactions");
      return { record, timeline: timelineOf(record) };
    },
  );

  app.get<{ Params: { id: string } }>("/admin/v1/agents/:id/health", async (request, reply) => {
    if (await proxied(request, reply, request.params.id)) return reply;
    return localAgent(request.params.id).health();
  });

  app.get<{ Params: { id: string } }>("/admin/v1/agents/:id/settings", async (request, reply) => {
    if (await proxied(request, reply, request.params.id)) return reply;
    return {
      settings: localAgent(request.params.id).settings(),
      restartOnly: RESTART_ONLY_SETTINGS,
    };
  });

  app.patch<{ Params: { id: string } }>("/admin/v1/agents/:id/settings", async (request, reply) => {
    if (await proxied(request, reply, request.params.id)) return reply;
    const agent = localAgent(request.params.id);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const restartOnly = Object.keys(body).filter((key) => key in RESTART_ONLY_SETTINGS);
    if (restartOnly.length > 0) {
      throw new HttpError(
        409,
        `needs a restart: ${restartOnly.map((key) => `${key} (${RESTART_ONLY_SETTINGS[key]})`).join(", ")}`,
      );
    }
    const patch = parse(LiveSettingsSchema.partial(), body);
    const before = agent.settings();
    let after: LiveSettings;
    try {
      after = agent.updateSettings(patch);
    } catch (error) {
      // The handle's contract: a TypeError is a bad value, and nothing changed.
      if (error instanceof TypeError) throw new HttpError(400, error.message);
      throw error;
    }
    await audit("settings.update", request.params.id, pick(before, Object.keys(patch)), pick(after, Object.keys(patch)));
    return { settings: after, restartOnly: RESTART_ONLY_SETTINGS };
  });

  app.get<{ Params: { id: string } }>("/admin/v1/agents/:id/config", async (request, reply) => {
    if (await proxied(request, reply, request.params.id)) return reply;
    return localAgent(request.params.id).config();
  });

  app.get<{ Params: { id: string } }>("/admin/v1/agents/:id/logs", async (request, reply) => {
    if (await proxied(request, reply, request.params.id)) return reply;
    const { limit } = parse(z.object({ limit: IntString(200, MAX_LIMIT) }).passthrough(), request.query);
    return localAgent(request.params.id).logs(limit);
  });

  // ── overview ────────────────────────────────────────────────────────────
  app.get("/admin/v1/overview", async (request) => {
    const window = windowOf(request.query);
    const perAgent = await allRows(window.fromMs, window.toMs, window.stepMs);
    const recentFrom = clock() - ACTIVE_WINDOW_MS;
    const lines = (measure: "requests" | "tokens" | "errors" | "costUsd"): Series[] =>
      perAgent
        .map(({ summary, rows }) => ({
          key: summary.name,
          points: series(rows, { fromMs: window.fromMs, toMs: window.toMs, stepMs: window.stepMs, measure })[0]!.points,
        }))
        .filter((line) => line.points.some((point) => point.v !== 0) || perAgent.length <= 8);
    const all = perAgent.flatMap(({ rows }) => rows);
    const agents = perAgent.map(({ summary, rows, all, forwardedToWatched }) => ({
      ...summary,
      totals: summarize(rows),
      // Requests this agent passed to a watched peer, counted under that peer.
      forwardedToWatched,
      active:
        summary.status === "running" &&
        // A gateway that only forwarded was still busy.
        all.some((row) => row.bucketMs + row.widthMs > recentFrom && row.count > 0),
    }));
    return {
      window: window.name,
      fromMs: window.fromMs,
      toMs: window.toMs,
      stepMs: window.stepMs,
      totals: summarize(all) satisfies Summary,
      agents,
      activeAgents: agents.filter((agent) => agent.active).length,
      // The newest requests on this host, so a console opened mid-stream has
      // something in its live panel before the next one arrives.
      recent: options.backend
        .agents()
        .flatMap((agent) => {
          const agentId = agent.summary().id;
          return agent.recorder.recent(RECENT_IN_OVERVIEW).map((record) => ({ agentId, record }));
        })
        .sort((a, b) => b.record.finishedAtMs - a.record.finishedAtMs)
        .slice(0, RECENT_IN_OVERVIEW),
      topTokens: [...agents]
        .sort((a, b) => b.totals.tokens - a.totals.tokens || a.name.localeCompare(b.name))
        .slice(0, 10)
        .map((agent) => ({
          id: agent.id,
          name: agent.name,
          model: agent.totals.models[0] ?? agent.model ?? null,
          tokens: agent.totals.tokens,
          requests: agent.totals.requests,
        })),
      series: {
        requests: lines("requests"),
        tokens: lines("tokens"),
        errors: lines("errors"),
        costUsd: lines("costUsd"),
        durationP95Ms: series(all, {
          fromMs: window.fromMs,
          toMs: window.toMs,
          stepMs: window.stepMs,
          measure: "durationP95Ms",
        }),
      },
    };
  });

  // ── security ────────────────────────────────────────────────────────────
  app.get("/admin/v1/security", async (request) => {
    const window = windowOf(request.query);
    const perAgent = await allRows(window.fromMs, window.toMs, window.stepMs);
    const refused = perAgent.flatMap(({ rows }) => rows).filter((row) => row.dims.refusal !== "");
    const healthOf = async (summary: AgentSummary): Promise<AgentHealth | null> => {
      if (summary.status !== "running") return null;
      try {
        const found = remoteFor(summary.id);
        if (found === null) return await localAgent(summary.id).health();
        const response = await found.remote.request("GET", `/agents/${encodeURIComponent(found.agentId)}/health`);
        return response.status === 200 ? (response.body as AgentHealth) : null;
      } catch {
        return null;
      }
    };
    const settingsOf = async (summary: AgentSummary): Promise<LiveSettings | null> => {
      if (summary.status !== "running") return null;
      try {
        const found = remoteFor(summary.id);
        if (found === null) return localAgent(summary.id).settings();
        const response = await found.remote.request("GET", `/agents/${encodeURIComponent(found.agentId)}/settings`);
        return response.status === 200 ? (response.body as { settings: LiveSettings }).settings : null;
      } catch {
        return null;
      }
    };
    const agents = await Promise.all(
      perAgent.map(async ({ summary, rows }) => {
        const [health, settings] = await Promise.all([healthOf(summary), settingsOf(summary)]);
        return {
          id: summary.id,
          name: summary.name,
          refusals: summarize(rows).refusals,
          connections: health?.connections ?? null,
          grant: health?.grant ?? null,
          attestation: health?.attestation ?? null,
          deniedSenders: settings?.deniedSenders ?? [],
          limits:
            settings === null
              ? null
              : {
                  maxConcurrentPerSender: settings.maxConcurrentPerSender,
                  maxRequestsPerMinutePerSender: settings.maxRequestsPerMinutePerSender,
                },
        };
      }),
    );
    const refusalSeries = series(
      refused,
      { fromMs: window.fromMs, toMs: window.toMs, stepMs: window.stepMs, measure: "requests", groupBy: "refusal", limit: 6 },
    );
    return {
      window: window.name,
      stepMs: window.stepMs,
      atMs: clock(),
      refusals: summarize(refused).refusals,
      series: refusalSeries,
      topRefusedSenders: top(refused, "sender", "requests", 10),
      agents,
    };
  });

  // ── prices, custom metrics, alerts, audit ───────────────────────────────
  app.get("/admin/v1/prices", async () => options.prices.get());

  app.put("/admin/v1/prices", async (request) => {
    const table = parse(PriceTableSchema, request.body);
    const before = options.prices.get();
    await options.documents.putDocument(DOCUMENT_KEYS.prices, table);
    options.prices.set(table);
    await audit("prices.update", "prices", before, table);
    return table;
  });

  const customMetrics = async (): Promise<CustomMetric[]> =>
    ((await options.documents.getDocument(DOCUMENT_KEYS.metrics)) as CustomMetric[] | null) ?? [];
  const alertRules = async (): Promise<AlertRule[]> =>
    ((await options.documents.getDocument(DOCUMENT_KEYS.alerts)) as AlertRule[] | null) ?? [];

  const upsertDocument = <T extends { id: string }>(
    key: string,
    schema: z.ZodType<T>,
    read: () => Promise<T[]>,
    label: string,
  ) => {
    app.put<{ Params: { id: string } }>(`/admin/v1/${label}/:id`, async (request) => {
      const item = parse(schema, { ...(request.body as object), id: request.params.id });
      const items = await read();
      const before = items.find((existing) => existing.id === item.id);
      await options.documents.putDocument(key, [...items.filter((existing) => existing.id !== item.id), item]);
      await audit(`${label}.${before === undefined ? "create" : "update"}`, item.id, before, item);
      return item;
    });
    app.delete<{ Params: { id: string } }>(`/admin/v1/${label}/:id`, async (request, reply) => {
      const items = await read();
      const before = items.find((existing) => existing.id === request.params.id);
      if (before === undefined) throw new HttpError(404, `no ${label} ${request.params.id}`);
      await options.documents.putDocument(key, items.filter((existing) => existing.id !== request.params.id));
      await audit(`${label}.delete`, request.params.id, before);
      void reply.code(204);
      return null;
    });
  };

  app.get("/admin/v1/custom-metrics", customMetrics);
  upsertDocument(DOCUMENT_KEYS.metrics, CustomMetricSchema, customMetrics, "custom-metrics");
  app.get<{ Params: { id: string } }>("/admin/v1/custom-metrics/:id/series", async (request) => {
    const metric = (await customMetrics()).find((candidate) => candidate.id === request.params.id);
    if (metric === undefined) throw new HttpError(404, `no custom metric ${request.params.id}`);
    const window = windowOf(request.query);
    const rows = (await allRows(window.fromMs, window.toMs, window.stepMs)).flatMap((entry) => entry.rows);
    return {
      metric,
      window: window.name,
      stepMs: window.stepMs,
      series: series(rows, {
        fromMs: window.fromMs,
        toMs: window.toMs,
        stepMs: window.stepMs,
        measure: metric.measure,
        filter: metric.filter,
        ...(metric.groupBy === undefined ? {} : { groupBy: metric.groupBy }),
      }),
      total: summarize(rows, metric.filter),
    };
  });

  app.get("/admin/v1/alerts", alertRules);
  upsertDocument(DOCUMENT_KEYS.alerts, AlertRuleSchema, alertRules, "alerts");
  app.get("/admin/v1/alerts/state", async (): Promise<AlertState[]> => {
    const rules = await alertRules();
    if (rules.length === 0) return [];
    const now = clock();
    const longest = Math.max(...rules.map((rule) => rule.windowMinutes)) * MINUTE_MS;
    const rows = (await allRows(now - longest - MINUTE_MS, now + MINUTE_MS, MINUTE_MS)).flatMap(
      (entry) => entry.rows,
    );
    return rules.map((rule) => evaluateAlert(rule, rows, now));
  });

  app.get("/admin/v1/audit", async (request) => {
    const { limit } = parse(z.object({ limit: IntString(100, MAX_LIMIT) }).passthrough(), request.query);
    return options.documents.audit(limit);
  });

  // ── live stream and Prometheus ──────────────────────────────────────────
  /**
   * An open console and the recorders it listens to. An agent that starts or
   * restarts gets a new recorder, so the set is reconciled on every tick and
   * after every agent action rather than fixed when the console connected.
   */
  interface Stream {
    reply: FastifyReply;
    subscriptions: Map<MetricsRecorder, () => void>;
  }
  const streams = new Set<Stream>();
  const syncSubscriptions = (stream: Stream) => {
    const current = new Map(options.backend.agents().map((agent) => [agent.recorder, agent] as const));
    for (const [recorder, unsubscribe] of stream.subscriptions) {
      if (!current.has(recorder)) {
        unsubscribe();
        stream.subscriptions.delete(recorder);
      }
    }
    for (const [recorder, agent] of current) {
      if (stream.subscriptions.has(recorder)) continue;
      const agentId = agent.summary().id;
      stream.subscriptions.set(
        recorder,
        recorder.subscribe((record) => {
          stream.reply.raw.write(`event: interaction\ndata: ${JSON.stringify({ agentId, record })}\n\n`);
        }),
      );
    }
  };
  const syncAllStreams = () => {
    for (const stream of streams) syncSubscriptions(stream);
  };
  app.get("/admin/v1/events", async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    reply.raw.write(": connected\n\n");
    const stream: Stream = { reply, subscriptions: new Map() };
    syncSubscriptions(stream);
    streams.add(stream);
    request.raw.on("close", () => {
      for (const unsubscribe of stream.subscriptions.values()) unsubscribe();
      streams.delete(stream);
    });
  });

  const tick = setInterval(() => {
    if (streams.size === 0) return;
    const payload = JSON.stringify(
      options.backend.agents().map((agent) => ({
        agentId: agent.summary().id,
        status: agent.summary().status,
        gauges: agent.gauges(),
        counters: agent.recorder.counters(),
      })),
    );
    for (const stream of streams) {
      syncSubscriptions(stream);
      stream.reply.raw.write(`event: tick\ndata: ${payload}\n\n`);
    }
  }, options.tickMs ?? 5_000);
  tick.unref();

  app.get("/admin/v1/prometheus", async (_request, reply) => {
    void reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
    return options.backend
      .agents()
      .map((agent) => renderPrometheus(agent.summary().name, agent.recorder.counters(), agent.gauges()))
      .join("");
  });

  // ── the console itself ──────────────────────────────────────────────────
  if (options.consoleDir !== undefined) {
    const root = options.consoleDir;
    app.get("/*", async (request, reply) => {
      if (request.url.startsWith("/admin/")) throw new HttpError(404, "not found");
      const file = await readStatic(root, request.url);
      if (file === null) throw new HttpError(404, "not found");
      void reply.header("content-type", file.contentType);
      if (file.immutable) void reply.header("cache-control", "public, max-age=31536000, immutable");
      return reply.send(file.body);
    });
  }

  const baseUrl = await app.listen({ host: options.host, port: options.port });
  return {
    baseUrl,
    async close() {
      clearInterval(tick);
      for (const stream of streams) stream.reply.raw.end();
      streams.clear();
      await app.close();
    },
  };
}

/** Peer and agent addresses compared as the same node: no trailing slash, any-host as loopback. */
function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").replace("://0.0.0.0", "://127.0.0.1").replace("://localhost", "://127.0.0.1").toLowerCase();
}

function pick(source: object, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    keys.filter((key) => (LIVE_SETTING_KEYS as string[]).includes(key)).map((key) => [key, (source as Record<string, unknown>)[key]]),
  );
}

export interface TimelineStep {
  step: string;
  atMs: number;
  /** Time since the request arrived. */
  offsetMs: number;
}

/** The phases of one request, in order, for the debug view. */
export function timelineOf(record: InteractionRecord): TimelineStep[] {
  const steps: [string, number | undefined][] = [
    ["received", record.receivedAtMs],
    ["admitted", record.phases.admittedAtMs],
    [record.placement.mode === "forwarded" ? "forwarded" : "placed", record.phases.placedAtMs],
    ["executor started", record.phases.executorStartAtMs],
    ["first token", record.firstTokenAtMs],
    ["checkpoint", record.phases.checkpointAtMs],
    [record.outcome === "completed" ? "completed" : `failed (${record.errorCode ?? "error"})`, record.finishedAtMs],
  ];
  return steps
    .filter((entry): entry is [string, number] => entry[1] !== undefined)
    .map(([step, atMs]) => ({ step, atMs, offsetMs: atMs - record.receivedAtMs }));
}

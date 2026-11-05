/**
 * Everything the console does: talk to the admin API and put the answers in
 * the store. Each action is called from an event handler, the poller, or the
 * live stream, never from a render.
 */
import { getState, pathOf, type Route, routeFromPath, setState, updateAgent } from "./store";
import type {
  AgentDetail,
  AlertRule,
  AlertState,
  AuditEntry,
  CustomMetric,
  InteractionDetail,
  LiveEvent,
  ModelPrice,
  Overview,
  Security,
  Series,
  SessionInfo,
  Tick,
  WindowName,
} from "./types";

const API = "/admin/v1";
const POLL_MS = 10_000;
const MAX_LIVE = 50;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method: init.method ?? "GET",
    credentials: "same-origin",
    headers: init.body === undefined ? {} : { "content-type": "application/json" },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  if (response.status === 401 && path !== "/login") {
    stopLive();
    setState({ session: "anonymous" });
    throw new ApiError(401, "log in again");
  }
  const text = await response.text();
  const body: unknown = text === "" ? null : JSON.parse(text);
  if (!response.ok) {
    const message = (body as { error?: string } | null)?.error ?? `${response.status}`;
    throw new ApiError(response.status, message);
  }
  return body as T;
}

const agentPath = (id: string) => `/agents/${encodeURIComponent(id)}`;

/** Runs an action and shows its failure instead of throwing into a handler. */
async function attempt(work: () => Promise<void>, notice?: string): Promise<boolean> {
  try {
    await work();
    setState({ error: null, ...(notice === undefined ? {} : { notice }) });
    return true;
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) {
      setState({ error: (error as Error).message, notice: null });
    }
    return false;
  }
}

// ── session ─────────────────────────────────────────────────────────────────

export async function boot(): Promise<void> {
  setState({ route: routeFromPath(window.location.pathname) });
  window.addEventListener("popstate", () => {
    setState({ route: routeFromPath(window.location.pathname) });
    void refresh();
  });
  try {
    const info = await api<SessionInfo>("/session");
    setState({ session: "authenticated", sessionInfo: info });
    startLive();
    await refresh();
  } catch {
    if (getState().session === "unknown") setState({ session: "anonymous" });
  }
}

export async function login(password: string): Promise<void> {
  try {
    await api("/login", { method: "POST", body: { password } });
    const info = await api<SessionInfo>("/session");
    setState({ session: "authenticated", sessionInfo: info, loginError: null });
    startLive();
    await refresh();
  } catch (error) {
    setState({ loginError: (error as Error).message });
  }
}

export async function logout(): Promise<void> {
  stopLive();
  await api("/logout", { method: "POST" }).catch(() => undefined);
  setState({ session: "anonymous", overview: null, agents: {} });
}

// ── navigation ──────────────────────────────────────────────────────────────

export function navigate(route: Route): void {
  const path = pathOf(route);
  if (window.location.pathname !== path) window.history.pushState(null, "", path);
  setState({ route, notice: null, error: null });
  void refresh();
}

export function setWindow(name: WindowName): void {
  setState({ window: name });
  void refresh();
}

// ── loading ─────────────────────────────────────────────────────────────────

let refreshing: Promise<void> | null = null;
let queued: Promise<void> | null = null;

/**
 * Loads what the current page shows. A call made while a load is running
 * queues one more load after it, which reads the route as it is by then, so
 * navigating mid-load never gets the previous page's data. Any number of
 * calls in that window share the one queued load.
 */
export function refresh(): Promise<void> {
  if (refreshing === null) {
    refreshing = attempt(loadRoute).then(() => {
      refreshing = null;
    });
    return refreshing;
  }
  queued ??= refreshing.then(() => {
    queued = null;
    return refresh();
  });
  return queued;
}

async function loadRoute(): Promise<void> {
  const { route, window: name } = getState();
  const alerts = api<AlertState[]>("/alerts/state").then((alertState) => setState({ alertState }));
  switch (route.page) {
    case "overview":
    case "agents":
      await Promise.all([loadOverview(name), alerts]);
      return;
    case "agent":
      await Promise.all([loadAgent(route.id, route.tab, name), alerts]);
      return;
    case "interaction": {
      const detail = await api<InteractionDetail>(
        `${agentPath(route.agentId)}/interactions/${encodeURIComponent(route.requestId)}`,
      );
      setState({ interaction: detail });
      return;
    }
    case "security": {
      const security = await api<Security>(`/security?window=${name}`);
      setState({ security });
      await alerts;
      return;
    }
    case "settings":
      await Promise.all([loadSettings(name), alerts]);
      return;
  }
}

async function loadOverview(name: WindowName): Promise<void> {
  const overview = await api<Overview>(`/overview?window=${name}`);
  setState({ overview });
}

async function loadAgent(id: string, tab: string, name: WindowName): Promise<void> {
  const base = agentPath(id);
  const seriesOf = async (query: string) =>
    (await api<{ series: Series[] }>(`${base}/series?window=${name}&${query}`)).series;
  const work: Promise<void>[] = [
    api<{ summary: AgentDetail["summary"] }>(`${base}/summary?window=${name}`).then(({ summary }) =>
      updateAgent(id, summary === undefined ? {} : { summary }),
    ),
  ];
  if (getState().overview === null) work.push(loadOverview(name));
  if (tab === "metrics") {
    work.push(
      Promise.all([
        seriesOf("measure=requests&groupBy=outcome"),
        seriesOf("measure=tokensPerSecond&groupBy=model"),
        seriesOf("measure=durationP95Ms"),
        seriesOf("measure=tokens&groupBy=model"),
      ]).then(([requests, tokensPerSecond, latency, byModel]) =>
        updateAgent(id, { series: { requests, tokensPerSecond, latency, byModel } }),
      ),
    );
  }
  if (tab === "metrics" || tab === "interactions") {
    work.push(api<AgentDetail["interactions"]>(`${base}/interactions?limit=200`).then((list) => updateAgent(id, list === undefined ? {} : { interactions: list })));
  }
  if (tab === "health") {
    work.push(
      api<NonNullable<AgentDetail["health"]>>(`${base}/health`).then(
        (health) => updateAgent(id, { health }),
        (error: Error) => updateAgent(id, { healthError: error.message }),
      ),
    );
  }
  if (tab === "settings") {
    work.push(
      api<{ settings: NonNullable<AgentDetail["settings"]>; restartOnly: Record<string, string> }>(`${base}/settings`).then(
        ({ settings, restartOnly }) => updateAgent(id, { settings, restartOnly }),
      ),
    );
  }
  if (tab === "config") {
    work.push(api<NonNullable<AgentDetail["config"]>>(`${base}/config`).then((config) => updateAgent(id, { config })));
  }
  if (tab === "logs") {
    work.push(api<NonNullable<AgentDetail["logs"]>>(`${base}/logs?limit=300`).then((logs) => updateAgent(id, { logs })));
  }
  await Promise.all(work);
}

async function loadSettings(name: WindowName): Promise<void> {
  const [prices, customMetrics, alerts, audit] = await Promise.all([
    api<Record<string, ModelPrice>>("/prices"),
    api<CustomMetric[]>("/custom-metrics"),
    api<AlertRule[]>("/alerts"),
    api<AuditEntry[]>("/audit?limit=100"),
  ]);
  setState({ prices, customMetrics, alerts, audit });
  const entries = await Promise.all(
    customMetrics.map(async (metric) => {
      const result = await api<{ series: Series[]; stepMs: number }>(
        `/custom-metrics/${encodeURIComponent(metric.id)}/series?window=${name}`,
      );
      return [metric.id, { series: result.series, stepMs: result.stepMs }] as const;
    }),
  );
  setState({ customSeries: Object.fromEntries(entries) });
}

// ── live updates ────────────────────────────────────────────────────────────

let source: EventSource | null = null;
let poller: ReturnType<typeof setInterval> | null = null;
let pendingRefresh: ReturnType<typeof setTimeout> | null = null;

function startLive(): void {
  if (source !== null) return;
  source = new EventSource(`${API}/events`);
  source.addEventListener("open", () => setState({ connected: true }));
  source.addEventListener("error", () => setState({ connected: false }));
  source.addEventListener("interaction", (event) => {
    const live = JSON.parse((event as MessageEvent<string>).data) as LiveEvent;
    setState((current) => ({ live: [live, ...current.live].slice(0, MAX_LIVE) }));
    // Many requests in a burst become one reload.
    pendingRefresh ??= setTimeout(() => {
      pendingRefresh = null;
      void refresh();
    }, 1_500);
  });
  source.addEventListener("tick", (event) => {
    const ticks = JSON.parse((event as MessageEvent<string>).data) as Tick[];
    setState({ ticks: Object.fromEntries(ticks.map((tick) => [tick.agentId, tick])) });
  });
  poller = setInterval(() => void refresh(), POLL_MS);
}

function stopLive(): void {
  source?.close();
  source = null;
  if (poller !== null) clearInterval(poller);
  poller = null;
  setState({ connected: false });
}

// ── changes ─────────────────────────────────────────────────────────────────

export function createAgent(spec: Record<string, unknown>): Promise<boolean> {
  return attempt(async () => {
    await api("/agents", { method: "POST", body: spec });
    await loadOverview(getState().window);
  }, `created ${String(spec["name"])}`);
}

export function agentAction(id: string, action: "start" | "stop" | "restart"): Promise<boolean> {
  return attempt(async () => {
    await api(`${agentPath(id)}/${action}`, { method: "POST" });
    await loadOverview(getState().window);
  }, `${action} sent`);
}

export function removeAgent(id: string): Promise<boolean> {
  return attempt(async () => {
    await api(agentPath(id), { method: "DELETE" });
    navigate({ page: "agents" });
  }, "agent removed");
}

export function saveSettings(id: string, patch: Record<string, unknown>): Promise<boolean> {
  return attempt(async () => {
    const result = await api<{ settings: NonNullable<AgentDetail["settings"]> }>(`${agentPath(id)}/settings`, {
      method: "PATCH",
      body: patch,
    });
    updateAgent(id, { settings: result.settings });
  }, "settings applied");
}

export function savePrices(prices: Record<string, ModelPrice>): Promise<boolean> {
  return attempt(async () => {
    await api("/prices", { method: "PUT", body: prices });
    await loadSettings(getState().window);
  }, "prices saved");
}

export function saveDocument(kind: "custom-metrics" | "alerts", id: string, body: Record<string, unknown>): Promise<boolean> {
  return attempt(async () => {
    await api(`/${kind}/${encodeURIComponent(id)}`, { method: "PUT", body });
    await loadSettings(getState().window);
  }, "saved");
}

export function deleteDocument(kind: "custom-metrics" | "alerts", id: string): Promise<boolean> {
  return attempt(async () => {
    await api(`/${kind}/${encodeURIComponent(id)}`, { method: "DELETE" });
    await loadSettings(getState().window);
  }, "deleted");
}

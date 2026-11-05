/**
 * The console's state lives in this module, outside React. Components read it
 * through useSyncExternalStore and never fetch: the actions in `actions.ts`
 * load data when the route changes, when a poll fires and when the live stream
 * says something happened (CLAUDE.md: no useEffect).
 */
import { useSyncExternalStore } from "react";
import type {
  AlertRule,
  AlertState,
  AuditEntry,
  AgentDetail,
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

export type Route =
  | { page: "overview" }
  | { page: "agents" }
  | { page: "agent"; id: string; tab: AgentTab }
  | { page: "interaction"; agentId: string; requestId: string }
  | { page: "security" }
  | { page: "settings" };

export const AGENT_TABS = ["metrics", "interactions", "health", "settings", "config", "logs"] as const;
export type AgentTab = (typeof AGENT_TABS)[number];

export interface State {
  session: "unknown" | "anonymous" | "authenticated";
  sessionInfo: SessionInfo | null;
  loginError: string | null;
  route: Route;
  window: WindowName;
  overview: Overview | null;
  security: Security | null;
  agents: Record<string, AgentDetail>;
  interaction: InteractionDetail | null;
  prices: Record<string, ModelPrice> | null;
  customMetrics: CustomMetric[] | null;
  customSeries: Record<string, { series: Series[]; stepMs: number }>;
  alerts: AlertRule[] | null;
  alertState: AlertState[];
  audit: AuditEntry[] | null;
  live: LiveEvent[];
  ticks: Record<string, Tick>;
  connected: boolean;
  /** The last action's failure, shown until the next one succeeds. */
  error: string | null;
  /** A short confirmation after a save. */
  notice: string | null;
}

export function initialState(): State {
  return {
    session: "unknown",
    sessionInfo: null,
    loginError: null,
    route: { page: "overview" },
    window: "1h",
    overview: null,
    security: null,
    agents: {},
    interaction: null,
    prices: null,
    customMetrics: null,
    customSeries: {},
    alerts: null,
    alertState: [],
    audit: null,
    live: [],
    ticks: {},
    connected: false,
    error: null,
    notice: null,
  };
}

let state: State = initialState();
const listeners = new Set<() => void>();

export function getState(): State {
  return state;
}

export function setState(patch: Partial<State> | ((current: State) => Partial<State>)): void {
  state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  for (const listener of listeners) listener();
}

/** Replaces the whole state; tests use it to render a fixture. */
export function resetState(next: State = initialState()): void {
  state = next;
  for (const listener of listeners) listener();
}

export function updateAgent(id: string, patch: Partial<AgentDetail>): void {
  setState((current) => ({
    agents: { ...current.agents, [id]: { ...current.agents[id], ...patch } },
  }));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = () => state;

/** The whole state. It is replaced, never mutated, so a render sees one consistent copy. */
export function useAppState(): State {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function routeFromPath(pathname: string): Route {
  const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "agents" && parts[1] !== undefined) {
    if (parts[2] === "interactions" && parts[3] !== undefined) {
      return { page: "interaction", agentId: parts[1], requestId: parts[3] };
    }
    const tab = (AGENT_TABS as readonly string[]).includes(parts[2] ?? "") ? (parts[2] as AgentTab) : "metrics";
    return { page: "agent", id: parts[1], tab };
  }
  if (parts[0] === "agents") return { page: "agents" };
  if (parts[0] === "settings") return { page: "settings" };
  if (parts[0] === "security") return { page: "security" };
  return { page: "overview" };
}

export function pathOf(route: Route): string {
  switch (route.page) {
    case "overview":
      return "/";
    case "agents":
      return "/agents";
    case "agent":
      return `/agents/${encodeURIComponent(route.id)}${route.tab === "metrics" ? "" : `/${route.tab}`}`;
    case "interaction":
      return `/agents/${encodeURIComponent(route.agentId)}/interactions/${encodeURIComponent(route.requestId)}`;
    case "security":
      return "/security";
    case "settings":
      return "/settings";
  }
}

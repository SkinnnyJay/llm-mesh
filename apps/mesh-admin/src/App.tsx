import { logout, navigate, setWindow } from "./lib/actions";
import { type Route, useAppState } from "./lib/store";
import { WINDOWS, type WindowName } from "./lib/types";
import { AgentPage } from "./pages/AgentDetail";
import { AgentsPage } from "./pages/Agents";
import { InteractionPage } from "./pages/Interaction";
import { Login } from "./pages/Login";
import { OverviewPage } from "./pages/Overview";
import { SecurityPage } from "./pages/Security";
import { SettingsPage } from "./pages/Settings";

const NAV: { label: string; route: Route; matches: Route["page"][] }[] = [
  { label: "Overview", route: { page: "overview" }, matches: ["overview"] },
  { label: "Agents", route: { page: "agents" }, matches: ["agents", "agent", "interaction"] },
  { label: "Security", route: { page: "security" }, matches: ["security"] },
  { label: "Metrics & settings", route: { page: "settings" }, matches: ["settings"] },
];

export function App() {
  const state = useAppState();
  if (state.session === "unknown") return null;
  if (state.session === "anonymous") return <Login />;
  const { route } = state;
  const firing = state.alertState.filter((alert) => alert.firing);

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex flex-wrap items-center gap-4 border-b border-[var(--axis)] bg-[var(--surface)] px-4 py-2">
        <span className="font-semibold">Mesh admin</span>
        <nav className="flex gap-1" aria-label="Main">
          {NAV.map((item) => (
            <button
              key={item.label}
              type="button"
              aria-current={item.matches.includes(route.page) ? "page" : undefined}
              className={`cursor-pointer rounded-md border-0 px-3 py-1.5 text-sm ${
                item.matches.includes(route.page)
                  ? "bg-[var(--grid)] text-[var(--ink)]"
                  : "bg-transparent text-[var(--ink-2)] hover:text-[var(--ink)]"
              }`}
              onClick={() => navigate(item.route)}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-[var(--ink-2)]">
            Window
            <select
              value={state.window}
              onChange={(event) => setWindow(event.target.value as WindowName)}
              className="rounded-md border border-[var(--axis)] bg-[var(--plane)] px-2 py-1 text-xs text-[var(--ink)]"
            >
              {WINDOWS.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <span className="text-xs text-[var(--ink-2)]" title="Live stream of requests">
            <span aria-hidden style={{ color: state.connected ? "var(--good)" : "var(--muted)" }}>
              {state.connected ? "● " : "○ "}
            </span>
            {state.connected ? "live" : "polling"}
          </span>
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent text-xs text-[var(--ink-2)] hover:text-[var(--ink)]"
            onClick={() => void logout()}
          >
            Log out
          </button>
        </div>
      </header>
      {firing.length === 0 ? null : (
        <div role="alert" className="border-b border-[var(--critical)] bg-[#2a1414] px-4 py-2 text-sm">
          <span aria-hidden className="text-[var(--critical)]">
            ▲{" "}
          </span>
          {firing.length === 1 ? "Alert firing: " : `${firing.length} alerts firing: `}
          {firing.map((alert) => alert.rule.name).join(", ")}
        </div>
      )}
      {state.error === null ? null : (
        <div role="alert" className="border-b border-[var(--axis)] px-4 py-2 text-sm">
          <span aria-hidden className="text-[var(--critical)]">
            ✕{" "}
          </span>
          {state.error}
        </div>
      )}
      {state.notice === null ? null : (
        <div role="status" className="border-b border-[var(--axis)] px-4 py-2 text-sm text-[var(--ink-2)]">
          <span aria-hidden className="text-[var(--good)]">
            ✓{" "}
          </span>
          {state.notice}
        </div>
      )}
      <main className="mx-auto w-full max-w-[1400px] flex-1 p-4">
        {route.page === "overview" ? <OverviewPage /> : null}
        {route.page === "agents" ? <AgentsPage /> : null}
        {route.page === "agent" ? <AgentPage id={route.id} tab={route.tab} /> : null}
        {route.page === "interaction" ? <InteractionPage agentId={route.agentId} requestId={route.requestId} /> : null}
        {route.page === "security" ? <SecurityPage /> : null}
        {route.page === "settings" ? <SettingsPage /> : null}
      </main>
    </div>
  );
}

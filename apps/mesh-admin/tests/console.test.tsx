/**
 * Deterministic tests of the console: every page rendered to HTML from a fixed
 * state, compared with a stored snapshot. A change to what a page shows shows
 * up as a diff in review, without a browser or a live model.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { App } from "../src/App";
import { colorFor } from "../src/components/LineChart";
import { setTimeZone } from "../src/lib/format";
import { pathOf, resetState, type Route, routeFromPath } from "../src/lib/store";
import { AGENT, fixtureState } from "./fixtures";

beforeAll(() => setTimeZone("UTC"));
afterEach(() => resetState());

function render(route: Route, overrides = {}): string {
  resetState(fixtureState({ route, ...overrides }));
  return renderToStaticMarkup(<App />);
}

/** One element per line, so a snapshot diff points at what changed. */
const pretty = (html: string) => html.replace(/></g, ">\n<");

const PAGES: [string, Route][] = [
  ["overview", { page: "overview" }],
  ["agents", { page: "agents" }],
  ["agent-metrics", { page: "agent", id: AGENT, tab: "metrics" }],
  ["agent-interactions", { page: "agent", id: AGENT, tab: "interactions" }],
  ["agent-health", { page: "agent", id: AGENT, tab: "health" }],
  ["agent-settings", { page: "agent", id: AGENT, tab: "settings" }],
  ["agent-config", { page: "agent", id: AGENT, tab: "config" }],
  ["agent-logs", { page: "agent", id: AGENT, tab: "logs" }],
  ["interaction", { page: "interaction", agentId: AGENT, requestId: "req_fixture_1" }],
  ["security", { page: "security" }],
  ["settings", { page: "settings" }],
];

describe("console pages", () => {
  for (const [name, route] of PAGES) {
    it(`renders ${name} as before`, async () => {
      await expect(pretty(render(route))).toMatchFileSnapshot(`./__snapshots__/${name}.html`);
    });
  }

  it("renders the login form, with the server's refusal", async () => {
    const html = render({ page: "overview" }, { session: "anonymous", loginError: "wrong password" });
    expect(html).toContain('type="password"');
    expect(html).toContain("wrong password");
    await expect(pretty(html)).toMatchFileSnapshot("./__snapshots__/login.html");
  });

  it("renders nothing until it knows whether there is a session", () => {
    expect(render({ page: "overview" }, { session: "unknown" })).toBe("");
  });
});

describe("what the overview shows", () => {
  it("puts the time series beside the agents, top token usage and totals", () => {
    const html = render({ page: "overview" });
    expect(html).toContain("Requests per agent");
    expect(html).toContain("Top token usage");
    expect(html).toContain("Active (5 min)");
    expect(html).toContain("34.6k"); // total tokens
    expect(html).toContain("$0.42"); // reported plus estimated cost
    expect(html.indexOf("research")).toBeLessThan(html.indexOf("helper"));
  });

  it("raises a banner for a firing alert, with an icon and words", () => {
    const html = render({ page: "overview" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("Alert firing: Error rate");
  });

  it("says when a chart has nothing to draw instead of drawing a flat line silently", () => {
    const quiet = fixtureState().overview!;
    const html = render(
      { page: "overview" },
      {
        overview: {
          ...quiet,
          series: { ...quiet.series, errors: quiet.series.errors.map((line) => ({ ...line, points: line.points.map((p) => ({ ...p, v: 0 })) })) },
        },
      },
    );
    expect(html).toContain("Nothing in this window");
  });
});

describe("what the debug views show", () => {
  it("explains a forwarded request: candidates, attempts and who reported its usage", () => {
    const html = render({ page: "interaction", agentId: AGENT, requestId: "req_fixture_1" });
    expect(html).toContain("does not run ollama");
    expect(html).toContain("dial-failed");
    expect(html).toContain("the peer that ran it (its claim)");
    expect(html).toContain("https://trace.example/req_fixture_1");
  });

  it("never shows a secret's value in the effective config", () => {
    const html = render({ page: "agent", id: AGENT, tab: "config" });
    expect(html).toContain("set (secret)");
  });

  it("offers create only with the executors this host allows", () => {
    const html = render({ page: "agents" }, { sessionInfo: { remoteTargets: [], allowedExecutors: ["fake"], traceUrlTemplate: null } });
    expect(html).toContain('<option value="fake"');
    expect(html).not.toContain('<option value="cli-agent"');
    const none = render({ page: "agents" }, { sessionInfo: { remoteTargets: [], allowedExecutors: [], traceUrlTemplate: null } });
    expect(none).not.toContain("Create an agent");
  });
});

describe("chart colours", () => {
  it("follow the series key, not its rank", () => {
    const keys = ["research", "helper", "gpu"];
    expect(colorFor("research", keys)).toBe(colorFor("research", ["helper", "gpu", "research"]));
    expect(colorFor("gpu", keys)).not.toBe(colorFor("helper", keys));
  });
});

describe("routes", () => {
  const routes: Route[] = [
    { page: "overview" },
    { page: "agents" },
    { page: "agent", id: "box~node_1", tab: "metrics" },
    { page: "agent", id: AGENT, tab: "logs" },
    { page: "interaction", agentId: AGENT, requestId: "req 1" },
    { page: "security" },
    { page: "settings" },
  ];
  it("round-trip through the address bar", () => {
    for (const route of routes) expect(routeFromPath(pathOf(route))).toEqual(route);
  });
  it("fall back to the overview for an unknown path", () => {
    expect(routeFromPath("/nowhere")).toEqual({ page: "overview" });
  });
});

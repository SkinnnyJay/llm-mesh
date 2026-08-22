import { afterEach, describe, expect, it, vi } from "vitest";
import { assertLabEnv, resolveLabBind, startLabServer } from "../src/server/index.js";

/**
 * mesh-lab spawns real nodes and exposes their control surface with no
 * authentication, so it is deliberately hard to start: it refuses to run
 * without an explicit opt-in, and refuses to bind anywhere but loopback
 * without a second one. Those two functions are the whole protection and
 * nothing exercised them.
 */

const labs: Array<Awaited<ReturnType<typeof startLabServer>>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (labs.length > 0) await labs.pop()!.stop();
});

describe("assertLabEnv", () => {
  it("refuses to start without an explicit opt-in", () => {
    vi.stubEnv("MESH_LAB", undefined);

    expect(() => assertLabEnv()).toThrow(/MESH_LAB=1/);
  });

  it.each(["0", "", "true", "yes"])("treats MESH_LAB=%o as not opted in", (value) => {
    // Anything looser would let a stray environment variable expose an
    // unauthenticated control surface.
    vi.stubEnv("MESH_LAB", value);

    expect(() => assertLabEnv()).toThrow(/MESH_LAB=1/);
  });

  it("allows the explicit opt-in", () => {
    vi.stubEnv("MESH_LAB", "1");

    expect(() => assertLabEnv()).not.toThrow();
  });
});

describe("resolveLabBind", () => {
  it("defaults to loopback", () => {
    vi.stubEnv("MESH_LAB_HOST", undefined);
    vi.stubEnv("MESH_LAB_PORT", undefined);

    expect(resolveLabBind()).toEqual({ host: "127.0.0.1", port: 8800 });
  });

  it.each(["127.0.0.1", "localhost", "::1"])("accepts %s without the remote opt-in", (host) => {
    vi.stubEnv("MESH_LAB_HOST", host);

    expect(resolveLabBind().host).toBe(host);
  });

  it.each(["0.0.0.0", "192.168.1.5", "::"])("refuses to bind %s without the remote opt-in", (host) => {
    // A wildcard bind here puts node lifecycle control on the LAN.
    vi.stubEnv("MESH_LAB_HOST", host);
    vi.stubEnv("MESH_LAB_ALLOW_REMOTE", undefined);

    expect(() => resolveLabBind()).toThrow(/MESH_LAB_ALLOW_REMOTE=1/);
  });

  it("binds a non-loopback host once the operator opts in twice", () => {
    vi.stubEnv("MESH_LAB_HOST", "0.0.0.0");
    vi.stubEnv("MESH_LAB_ALLOW_REMOTE", "1");

    expect(resolveLabBind().host).toBe("0.0.0.0");
  });

  it.each(["0", "65536", "-1", "1.5", "abc", ""])("rejects the port %o", (port) => {
    vi.stubEnv("MESH_LAB_PORT", port);

    expect(() => resolveLabBind()).toThrow(/invalid MESH_LAB_PORT/);
  });

  it("accepts the highest bindable port", () => {
    vi.stubEnv("MESH_LAB_PORT", "65535");

    expect(resolveLabBind().port).toBe(65_535);
  });
});

describe("lab read-only routes", () => {
  async function lab(seedDemo = false) {
    const started = await startLabServer({ host: "127.0.0.1", port: 0, seedDemo });
    labs.push(started);
    return started;
  }

  it("reports health", async () => {
    const response = await (await lab()).app.inject({ method: "GET", url: "/api/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, lab: true });
  });

  it("starts with an empty topology when the demo seed is declined", async () => {
    const response = await (await lab()).app.inject({ method: "GET", url: "/api/topology" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ actors: [], links: [] });
  });

  it("starts with an empty event log when the demo seed is declined", async () => {
    const response = await (await lab()).app.inject({ method: "GET", url: "/api/events/recent" });

    expect(response.json()).toEqual({ events: [] });
  });

  it("seeds the demo mesh unless asked not to", async () => {
    // seedDemo is opt-out (`!== false`), so the default lab is populated. A
    // caller that passes nothing gets actors, not an empty canvas.
    const response = await (await lab(true)).app.inject({ method: "GET", url: "/api/topology" });

    expect(response.json().actors.length).toBeGreaterThan(0);
  });

  it("answers 404 for an unknown route rather than the SPA shell", async () => {
    const response = await (await lab()).app.inject({ method: "GET", url: "/api/nope" });

    expect(response.statusCode).toBe(404);
  });
});

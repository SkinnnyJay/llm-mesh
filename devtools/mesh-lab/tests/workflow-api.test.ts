import { afterEach, describe, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";
import { startLabServer } from "../src/server/index.js";

const labs: Array<Awaited<ReturnType<typeof startLabServer>>> = [];

afterEach(async () => {
  while (labs.length > 0) {
    await defined(labs.pop()).stop();
  }
});

describe("POST /api/workflows/run", () => {
  it("rejects malformed actor creation as a client error", async () => {
    const lab = await startLabServer({ host: "127.0.0.1", port: 0 });
    labs.push(lab);

    const response = await lab.app.inject({
      method: "POST",
      url: "/api/nodes",
      payload: { executor: "unsupported" },
    });

    expect(response.statusCode).toBe(400);
  });

  it("rejects malformed direct chat as a client error", async () => {
    const lab = await startLabServer({ host: "127.0.0.1", port: 0 });
    labs.push(lab);

    const response = await lab.app.inject({
      method: "POST",
      url: "/api/clients/missing/chat",
      payload: {},
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid_chat_request" });
  });

  it("returns not found for an unknown node lifecycle request", async () => {
    const lab = await startLabServer({ host: "127.0.0.1", port: 0 });
    labs.push(lab);

    const response = await lab.app.inject({
      method: "POST",
      url: "/api/nodes/missing/restart",
    });

    expect(response.statusCode).toBe(404);
  });

  it("returns not found when creating a client for an unknown gateway", async () => {
    const lab = await startLabServer({ host: "127.0.0.1", port: 0 });
    labs.push(lab);

    const response = await lab.app.inject({
      method: "POST",
      url: "/api/clients",
      payload: { gatewayId: "missing" },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "unknown gateway node: missing" });
  });

  it("runs a simulated public Slack request through the seeded mesh", async () => {
    const lab = await startLabServer({ host: "127.0.0.1", port: 0 });
    labs.push(lab);

    const response = await lab.app.inject({
      method: "POST",
      url: "/api/workflows/run",
      payload: {
        source: "slack",
        sensitivity: "public",
        message: "Summarize the deployment status",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      source: "slack",
      sensitivity: "public",
      status: "completed",
    });
  });

  it("rejects a malformed workflow request without starting work", async () => {
    const lab = await startLabServer({ host: "127.0.0.1", port: 0 });
    labs.push(lab);

    const response = await lab.app.inject({
      method: "POST",
      url: "/api/workflows/run",
      payload: { source: "slack", sensitivity: "public" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid_workflow_request" });
    expect(
      lab.supervisor.topology().actors.filter((actor) => actor.role === "client"),
    ).toHaveLength(1);
  });
});

describe("actor id path parameters", () => {
  it("rejects an id that is not a lab actor id", async () => {
    const lab = await startLabServer({ host: "127.0.0.1", port: 0 });
    labs.push(lab);

    const response = await lab.app.inject({
      method: "GET",
      url: "/api/actors/..%2F..%2Fetc%2Fpasswd",
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid actor id" });
  });

  it("still answers 404 for a well-formed id nobody has", async () => {
    const lab = await startLabServer({ host: "127.0.0.1", port: 0 });
    labs.push(lab);

    const response = await lab.app.inject({
      method: "DELETE",
      url: "/api/nodes/node_deadbeef",
    });

    expect(response.statusCode).toBe(404);
  });
});

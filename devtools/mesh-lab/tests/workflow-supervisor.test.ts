import { access } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { startNode } from "mesh-node";
import { LabEventBus } from "../src/server/events.js";
import { LabSupervisor } from "../src/server/supervisor.js";
import type { LabNodeActor } from "../src/shared/lab-types.js";
import { createWorkflowScenario } from "../src/shared/lab-types.js";

const supervisors: LabSupervisor[] = [];

afterEach(async () => {
  while (supervisors.length > 0) {
    await supervisors.pop()!.shutdown();
  }
});

describe("LabSupervisor.runWorkflow", () => {
  it("removes a stopped node's ephemeral data directory", async () => {
    const supervisor = new LabSupervisor(new LabEventBus());
    supervisors.push(supervisor);
    const node = await supervisor.createNode();
    const dataDir = node.dataDir;

    await supervisor.stopNode(node.id);

    expect(dataDir).toBeDefined();
    await expect(access(dataDir!)).rejects.toThrow();
  });

  it("rejects a private Jira workflow when its only worker is public", async () => {
    const supervisor = new LabSupervisor(new LabEventBus());
    supervisors.push(supervisor);
    const publicWorker = await supervisor.createNode({ trustProfile: "public" });
    await supervisor.createNode({ peerIds: [publicWorker.id] });

    const result = await supervisor.runWorkflow(
      createWorkflowScenario({
        source: "jira",
        sensitivity: "private",
        message: "Investigate private incident details",
      }),
    );

    expect(result).toMatchObject({
      source: "jira",
      sensitivity: "private",
      status: "rejected",
      reason: expect.stringMatching(/policy|eligible|public/i),
    });
    expect(supervisor.topology().actors.filter((actor) => actor.role === "client")).toHaveLength(0);
  });

  it("uses the owned gateway that has configured peers", async () => {
    const bus = new LabEventBus();
    const supervisor = new LabSupervisor(bus);
    supervisors.push(supervisor);
    const worker = await supervisor.createNode({ label: "Worker" });
    const gateway = await supervisor.createNode({ label: "Gateway", peerIds: [worker.id] });

    await supervisor.runWorkflow(
      createWorkflowScenario({
        source: "slack",
        sensitivity: "public",
        message: "Summarize deployment status",
      }),
    );

    expect(bus.getRecent()).toContainEqual(
      expect.objectContaining({ kind: "wire", from: gateway.id, to: worker.id, stage: "forward" }),
    );
    expect(supervisor.topology().actors.filter((actor) => actor.role === "client")).toHaveLength(0);
  });

  it("restarts a gateway in place so its client session remains usable", async () => {
    const supervisor = new LabSupervisor(new LabEventBus());
    supervisors.push(supervisor);
    const worker = await supervisor.createNode({ label: "Worker" });
    const gateway = await supervisor.createNode({ label: "Gateway", peerIds: [worker.id] });
    const client = supervisor.createClient({ gatewayId: gateway.id });

    const restarted = await supervisor.restartNode(gateway.id);

    expect(restarted).toMatchObject({ id: gateway.id, restartCount: 1 });
    await expect(supervisor.chat(client.id, "Check the restart path")).resolves.toMatchObject({
      actor: expect.objectContaining({ gatewayId: gateway.id }),
    });
  });

  it("retries a restart after a transient start failure", async () => {
    let failNextStart = false;
    const supervisor = new LabSupervisor(
      new LabEventBus(),
      async (options) => {
        if (failNextStart) {
          failNextStart = false;
          throw new Error("simulated transient start failure");
        }
        return startNode(options);
      },
    );
    supervisors.push(supervisor);
    const gateway = await supervisor.createNode({ label: "Gateway" });
    failNextStart = true;

    await expect(supervisor.restartNode(gateway.id)).rejects.toThrow("simulated transient start failure");
    expect(supervisor.topology().actors).toContainEqual(
      expect.objectContaining({ id: gateway.id, status: "down" }),
    );

    // A peer that is down must not be advertised as healthy in the same
    // payload that marks it down — which is what happens if liveness is
    // derived from registry membership rather than from the peer.
    const worker = await supervisor.createNode({ label: "Worker", peerIds: [gateway.id] });
    const workerActor = supervisor
      .topology()
      .actors.find(
        (actor): actor is LabNodeActor =>
          actor.id === worker.id && actor.role === "node",
      );
    expect(
      workerActor?.peers?.find((peer) => peer.labActorId === gateway.id)?.healthy,
    ).toBe(false);

    await expect(supervisor.restartNode(gateway.id)).resolves.toMatchObject({
      id: gateway.id,
      restartCount: 1,
      status: "up",
    });
  });
});

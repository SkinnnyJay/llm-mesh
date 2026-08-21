import { afterEach, describe, expect, it } from "vitest";
import { LabEventBus } from "../src/server/events.js";
import { ClientRegistry } from "../src/server/client-registry.js";
import { NodeRegistry } from "../src/server/node-registry.js";

/**
 * The registries exist so node and client lifetimes can be exercised without
 * standing up a supervisor. These are the couplings the split has to preserve:
 * an inference actor lives exactly as long as its node, and a client is
 * meaningless without a registered gateway.
 */
const registries: NodeRegistry[] = [];

afterEach(async () => {
  while (registries.length > 0) await registries.pop()!.stopAll();
});

function nodes(): NodeRegistry {
  const registry = new NodeRegistry(new LabEventBus());
  registries.push(registry);
  return registry;
}

describe("NodeRegistry", () => {
  it("creates an inference actor alongside its node and drops it with the node", async () => {
    const registry = nodes();
    const node = await registry.create({ label: "Worker" });

    expect(registry.inferenceForNode(node.id)?.id).toBe(node.inferenceActorId);
    expect(registry.actors().map((actor) => actor.role).sort()).toEqual([
      "inference",
      "node",
    ]);

    await registry.stop(node.id);

    expect(registry.inferenceForNode(node.id)).toBeUndefined();
    expect(registry.actors()).toEqual([]);
  });

  it("links a node to its executor, and to peers it actually knows", async () => {
    const registry = nodes();
    const worker = await registry.create({ label: "Worker" });
    const gateway = await registry.create({ label: "Gateway", peerIds: [worker.id] });

    const kinds = registry.links().map((link) => link.kind).sort();

    expect(kinds).toEqual(["inference", "inference", "peer"]);
    expect(
      registry.links().find((link) => link.kind === "peer"),
    ).toMatchObject({ from: gateway.id, to: worker.id });
  });

  it("refuses to stop a node it does not have", async () => {
    await expect(nodes().stop("node_missing")).rejects.toThrow(/unknown node/);
  });
});

describe("ClientRegistry", () => {
  it("refuses a client when no node exists to gateway it", () => {
    const bus = new LabEventBus();
    const registry = new ClientRegistry(bus, nodes());

    expect(() => registry.create()).toThrow(/create a node before/);
  });

  it("adopts the only node as gateway, and links to it", async () => {
    const bus = new LabEventBus();
    const nodeRegistry = nodes();
    const gateway = await nodeRegistry.create({ label: "Gateway" });
    const registry = new ClientRegistry(bus, nodeRegistry);

    const client = registry.create({ label: "Client" });

    expect(client.gatewayId).toBe(gateway.id);
    expect(registry.links()).toEqual([
      { id: `client:${client.id}:${gateway.id}`, from: client.id, to: gateway.id, kind: "client" },
    ]);
  });

  it("stops linking a client whose gateway has gone", async () => {
    const bus = new LabEventBus();
    const nodeRegistry = nodes();
    const gateway = await nodeRegistry.create({ label: "Gateway" });
    const registry = new ClientRegistry(bus, nodeRegistry);
    registry.create({ label: "Client" });

    await nodeRegistry.stop(gateway.id);

    // The client is still registered; it just has nothing to point at.
    expect(registry.actors()).toHaveLength(1);
    expect(registry.links()).toEqual([]);
  });
});

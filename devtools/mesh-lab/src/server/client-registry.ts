/**
 * The lab clients, each bound to one gateway node for the life of its session.
 *
 * A client is meaningless without its gateway, so this registry reads the node
 * registry rather than holding node state of its own — the gateway is looked up
 * on every build, which is what makes a client whose gateway has gone show as
 * unlinked instead of pointing at an id nobody has.
 */
import { randomUUID } from "node:crypto";
import {
  colorForId,
  type LabClientActor,
  type LabEventBus,
  type LabLink,
} from "./events.js";
import { buildClientActor } from "./actors.js";
import type { ManagedClient } from "./state.js";
import type { NodeRegistry } from "./node-registry.js";

export interface CreateClientOptions {
  gatewayId?: string;
  label?: string;
}

export class ClientRegistry {
  private readonly clients = new Map<string, ManagedClient>();

  constructor(
    private readonly bus: LabEventBus,
    private readonly nodes: NodeRegistry,
  ) {}

  has(id: string): boolean {
    return this.clients.has(id);
  }

  get(id: string): ManagedClient | undefined {
    return this.clients.get(id);
  }

  values(): ManagedClient[] {
    return [...this.clients.values()];
  }

  actors(): LabClientActor[] {
    return this.values().map((client) => client.actor);
  }

  actorFor(id: string): LabClientActor | undefined {
    return this.clients.get(id)?.actor;
  }

  /** One edge per client whose gateway is still registered. */
  links(): LabLink[] {
    return this.values()
      .filter((client) => this.nodes.has(client.gatewayId))
      .map((client) => ({
        id: `client:${client.actor.id}:${client.gatewayId}`,
        from: client.actor.id,
        to: client.gatewayId,
        kind: "client" as const,
      }));
  }

  refresh(id: string): void {
    const managed = this.clients.get(id);
    if (managed === undefined) return;
    managed.actor = buildClientActor(managed, this.nodes.managed);
  }

  create(options: CreateClientOptions = {}): LabClientActor {
    const gatewayId = options.gatewayId ?? this.nodes.firstId();
    if (gatewayId === undefined) {
      throw new Error("create a node before creating a client");
    }
    const gateway = this.nodes.get(gatewayId);
    if (gateway === undefined) {
      throw new Error(`unknown gateway node: ${gatewayId}`);
    }

    const actorId = `client_${randomUUID().slice(0, 8)}`;
    const label = options.label ?? `Client ${actorId.slice(-4)}`;
    const sessionId = `lab_${randomUUID().slice(0, 12)}`;
    const createdAtMs = Date.now();

    const actor: LabClientActor = {
      id: actorId,
      role: "client",
      label,
      color: colorForId(actorId),
      status: "up",
      createdAtMs,
      gatewayId,
      gatewayNodeId: gateway.running.nodeId,
      gatewayBaseUrl: gateway.running.baseUrl,
      gatewayLabel: gateway.actor.label,
      sessionId,
      turnCount: 0,
      messageCount: 0,
    };
    this.clients.set(actorId, {
      actor,
      gatewayId,
      sessionId,
      createdAtMs,
      messageCount: 0,
      turnCount: 0,
    });
    this.bus.emit({ kind: "actor.up", actorId, role: "client", label, at: Date.now() });
    return actor;
  }

  stop(id: string): void {
    if (!this.clients.delete(id)) throw new Error(`unknown client: ${id}`);
    this.bus.emit({ kind: "actor.down", actorId: id, role: "client", at: Date.now() });
  }
}

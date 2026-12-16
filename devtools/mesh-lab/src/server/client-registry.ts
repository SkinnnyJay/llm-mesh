import { randomUUID } from "node:crypto";
import { buildClientActor } from "./actors.js";
import { colorForId, type LabClientActor, type LabEventBus, type LabLink } from "./events.js";
import type { NodeRegistry } from "./node-registry.js";
import type { ManagedClient } from "./state.js";

const ACTOR_ID_CHARS = 8;
const LABEL_SUFFIX_CHARS = 4;
const SESSION_ID_CHARS = 12;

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

    const actorId = `client_${randomUUID().slice(0, ACTOR_ID_CHARS)}`;
    const label = options.label ?? `Client ${actorId.slice(-LABEL_SUFFIX_CHARS)}`;
    const sessionId = `lab_${randomUUID().slice(0, SESSION_ID_CHARS)}`;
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

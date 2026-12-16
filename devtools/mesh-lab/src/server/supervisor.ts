import { startNode } from "mesh-node";
import { ClientRegistry, type CreateClientOptions } from "./client-registry.js";
import {
  type LabActor,
  type LabClientActor,
  type LabEventBus,
  type LabNodeActor,
  previewText,
  type Topology,
  type WorkflowResult,
  type WorkflowScenario,
} from "./events.js";
import { runLabChat } from "./lab-chat.js";
import { type CreateNodeOptions, NodeRegistry } from "./node-registry.js";

export class LabSupervisor {
  private readonly nodes: NodeRegistry;
  private readonly clients: ClientRegistry;

  constructor(
    private readonly bus: LabEventBus,
    startNodeForLab: typeof startNode = startNode,
  ) {
    this.nodes = new NodeRegistry(bus, startNodeForLab);
    this.clients = new ClientRegistry(bus, this.nodes);
  }

  topology(): Topology {
    return {
      actors: [...this.nodes.actors(), ...this.clients.actors()],
      links: [...this.nodes.links(), ...this.clients.links()],
    };
  }

  getActor(id: string): LabActor | undefined {
    return this.nodes.actorFor(id) ?? this.clients.actorFor(id);
  }

  /** Refresh live fields for a node or client; returns the updated actor. */
  async refreshActor(id: string): Promise<LabActor | undefined> {
    if (this.nodes.has(id)) {
      await this.nodes.refresh(id);
      return this.nodes.actorFor(id);
    }
    if (this.clients.has(id)) {
      this.clients.refresh(id);
      return this.clients.actorFor(id);
    }
    return this.nodes.actorFor(id);
  }

  async createNode(options: CreateNodeOptions = {}): Promise<LabNodeActor> {
    return this.nodes.create(options);
  }

  async stopNode(id: string): Promise<void> {
    return this.nodes.stop(id);
  }

  async restartNode(id: string): Promise<LabNodeActor> {
    return this.nodes.restart(id);
  }

  createClient(options: CreateClientOptions = {}): LabClientActor {
    return this.clients.create(options);
  }

  stopClient(id: string): void {
    this.clients.stop(id);
  }

  chat(
    clientId: string,
    message: string,
    privateWork = false,
  ): Promise<{ reply: string; requestId: string; actor: LabActor }> {
    const context = { bus: this.bus, nodes: this.nodes, clients: this.clients };
    return runLabChat(context, clientId, message, privateWork);
  }

  /** Runs a local collaboration scenario through the existing client/node path. */
  async runWorkflow(scenario: WorkflowScenario): Promise<WorkflowResult> {
    const ownedNodes = this.nodes.values().filter((node) => node.trustProfile === "owned");
    const gateway = ownedNodes.find((node) => node.peers.length > 0) ?? ownedNodes[0];
    if (gateway === undefined) {
      throw new Error("workflow requires an owned gateway node");
    }
    const client = this.createClient({
      gatewayId: gateway.actor.id,
      label: `${scenario.source} workflow`,
    });
    try {
      const result = await this.chat(
        client.id,
        scenario.message,
        scenario.sensitivity === "private",
      );
      return {
        workflowId: scenario.id,
        source: scenario.source,
        sensitivity: scenario.sensitivity,
        status: "completed",
        sessionId: client.sessionId ?? "",
        requestId: result.requestId,
        preview: previewText(result.reply),
      };
    } catch (error) {
      return {
        workflowId: scenario.id,
        source: scenario.source,
        sensitivity: scenario.sensitivity,
        status: "rejected",
        sessionId: client.sessionId ?? "",
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.stopClient(client.id);
    }
  }

  async seedDemo(): Promise<Topology> {
    const worker = await this.createNode({
      label: "Worker B",
      trustProfile: "owned",
    });
    const gateway = await this.createNode({
      label: "Gateway A",
      trustProfile: "owned",
      peerIds: [worker.id],
    });
    this.createClient({ gatewayId: gateway.id, label: "Client 1" });
    return this.topology();
  }

  async shutdown(): Promise<void> {
    for (const client of this.clients.values()) {
      this.clients.stop(client.actor.id);
    }
    await this.nodes.stopAll();
  }
}

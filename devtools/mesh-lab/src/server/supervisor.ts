import { randomUUID } from "node:crypto";
import { chat, NodeRejectedError } from "mesh-client";
import { startNode } from "mesh-node";
import {
  previewText,
  type LabActor,
  type LabClientActor,
  type LabEventBus,
  type LabNodeActor,
  type Topology,
  type WorkflowResult,
  type WorkflowScenario,
} from "./events.js";
import { ClientRegistry, type CreateClientOptions } from "./client-registry.js";
import { NodeRegistry, type CreateNodeOptions } from "./node-registry.js";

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
    // An inference actor has no live fields of its own.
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

  async chat(
    clientId: string,
    message: string,
    privateWork = false,
  ): Promise<{ reply: string; requestId: string; actor: LabActor }> {
    const client = this.clients.get(clientId);
    if (!client) throw new Error(`unknown client: ${clientId}`);
    const gateway = this.nodes.get(client.gatewayId);
    if (!gateway) throw new Error(`gateway gone: ${client.gatewayId}`);

    const requestId = `req_${randomUUID().slice(0, 10)}`;
    const preview = previewText(message);
    const t0 = Date.now();

    client.lastRequestId = requestId;
    client.lastPromptPreview = preview;
    delete client.lastError;
    client.lastStage = "handshake";
    client.messageCount += 1;

    this.bus.emit({
      kind: "wire",
      from: clientId,
      to: client.gatewayId,
      stage: "handshake",
      requestId,
      preview,
      at: Date.now(),
    });

    const peerIds = gateway.peers.filter(
      (id) => this.nodes.get(id)?.isRunning === true,
    );
    const workerId = peerIds[0];
    const executeOn = workerId ?? client.gatewayId;
    const inference = this.nodes.inferenceForNode(executeOn);

    if (workerId && workerId !== client.gatewayId) {
      client.lastStage = "forward";
      this.bus.emit({
        kind: "wire",
        from: client.gatewayId,
        to: workerId,
        stage: "forward",
        requestId,
        at: Date.now(),
      });
    }

    client.lastStage = "admit";
    this.bus.emit({
      kind: "wire",
      from: clientId,
      to: client.gatewayId,
      stage: "admit",
      requestId,
      at: Date.now(),
    });

    if (inference) {
      client.lastStage = "stream";
      this.bus.emit({
        kind: "wire",
        from: executeOn,
        to: inference.id,
        stage: "stream",
        requestId,
        at: Date.now(),
      });
    }

    try {
      const reply = await chat({
        url: gateway.running.baseUrl,
        message,
        sessionId: client.sessionId,
        private: privateWork,
      });

      const replyPreview = previewText(reply);
      client.lastReplyPreview = replyPreview;
      client.lastLatencyMs = Date.now() - t0;
      client.turnCount += 1;
      client.lastStage = "checkpoint";
      delete client.lastError;

      if (inference) {
        this.bus.emit({
          kind: "wire",
          from: inference.id,
          to: executeOn,
          stage: "stream",
          requestId,
          preview: replyPreview,
          at: Date.now(),
        });
      }

      this.bus.emit({
        kind: "wire",
        from: client.gatewayId,
        to: clientId,
        stage: "stream",
        requestId,
        preview: replyPreview,
        at: Date.now(),
      });

      this.bus.emit({
        kind: "wire",
        from: executeOn,
        to: client.gatewayId === executeOn ? clientId : client.gatewayId,
        stage: "checkpoint",
        requestId,
        at: Date.now(),
      });

      this.clients.refresh(clientId);
      await this.nodes.refresh(client.gatewayId);
      if (workerId) await this.nodes.refresh(workerId);

      return { reply, requestId, actor: this.clients.get(clientId)!.actor };
    } catch (error) {
      const code =
        error instanceof NodeRejectedError
          ? error.code
          : (error as Error).message;
      client.lastError = code;
      client.lastLatencyMs = Date.now() - t0;
      client.lastStage = "deny";
      this.clients.refresh(clientId);
      this.bus.emit({
        kind: "wire",
        from: client.gatewayId,
        to: clientId,
        stage: "deny",
        requestId,
        preview: code,
        at: Date.now(),
      });
      throw error;
    }
  }

  /** Runs a local collaboration scenario through the existing client/node path. */
  async runWorkflow(scenario: WorkflowScenario): Promise<WorkflowResult> {
    const ownedNodes = this.nodes
      .values()
      .filter((node) => node.trustProfile === "owned");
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

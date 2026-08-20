import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { chat, NodeRejectedError, fetchNodeProfile } from "mesh-client";
import { startNode, type RunningNode } from "mesh-node";
import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";
import {
  colorForId,
  previewText,
  type LabActor,
  type LabEventBus,
  type LabLink,
  type LabPeerRef,
  type Topology,
  type WireStage,
  type WorkflowResult,
  type WorkflowScenario,
  type LabNodeActor,
  type LabClientActor,
  type LabInferenceActor,
} from "./events.js";

type ManagedNode = {
  actor: LabNodeActor;
  running: RunningNode;
  dataDir: string;
  peers: string[];
  trustProfile: "owned" | "public";
  executor: "fake" | "ollama";
  createdAtMs: number;
  restartCount: number;
  isRunning: boolean;
  inferenceActorId: string;
};

type ManagedClient = {
  actor: LabClientActor;
  gatewayId: string;
  sessionId: string;
  createdAtMs: number;
  messageCount: number;
  turnCount: number;
  lastRequestId?: string;
  lastLatencyMs?: number;
  lastStage?: WireStage;
  lastError?: string;
  lastPromptPreview?: string;
  lastReplyPreview?: string;
};

type ManagedInference = {
  actor: LabInferenceActor;
  nodeId: string;
};

async function fetchJson(
  baseUrl: string,
  route: string,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchWithTimeout(`${baseUrl.replace(/\/$/, "")}${route}`);
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    return (await readJsonWithLimit(res)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class LabSupervisor {
  private readonly nodes = new Map<string, ManagedNode>();
  private readonly clients = new Map<string, ManagedClient>();
  private readonly inferences = new Map<string, ManagedInference>();
  private readonly dataDirs: string[] = [];

  constructor(
    private readonly bus: LabEventBus,
    private readonly startNodeForLab: typeof startNode = startNode,
  ) {}

  private releaseDataDir(dataDir: string): void {
    const index = this.dataDirs.indexOf(dataDir);
    if (index >= 0) this.dataDirs.splice(index, 1);
  }

  topology(): Topology {
    const actors: LabActor[] = [
      ...[...this.nodes.values()].map((n) => n.actor),
      ...[...this.clients.values()].map((c) => c.actor),
      ...[...this.inferences.values()].map((i) => i.actor),
    ];
    const links: LabLink[] = [];

    for (const node of this.nodes.values()) {
      for (const peerActorId of node.peers) {
        if (this.nodes.has(peerActorId)) {
          links.push({
            id: `peer:${node.actor.id}:${peerActorId}`,
            from: node.actor.id,
            to: peerActorId,
            kind: "peer",
          });
        }
      }
      const inf = this.inferences.get(node.inferenceActorId);
      if (inf) {
        links.push({
          id: `inf:${node.actor.id}:${inf.actor.id}`,
          from: node.actor.id,
          to: inf.actor.id,
          kind: "inference",
        });
      }
    }

    for (const client of this.clients.values()) {
      if (this.nodes.has(client.gatewayId)) {
        links.push({
          id: `client:${client.actor.id}:${client.gatewayId}`,
          from: client.actor.id,
          to: client.gatewayId,
          kind: "client",
        });
      }
    }

    return { actors, links };
  }

  getActor(id: string): LabActor | undefined {
    return (
      this.nodes.get(id)?.actor ??
      this.clients.get(id)?.actor ??
      this.inferences.get(id)?.actor
    );
  }

  /** Refresh live fields for a node or client; returns updated actor. */
  async refreshActor(id: string): Promise<LabActor | undefined> {
    if (this.nodes.has(id)) {
      await this.refreshNode(id);
      return this.nodes.get(id)?.actor;
    }
    if (this.clients.has(id)) {
      this.refreshClient(id);
      return this.clients.get(id)?.actor;
    }
    return this.inferences.get(id)?.actor;
  }

  private peerRefs(peerIds: string[]): LabPeerRef[] {
    return peerIds.map((peerId) => {
      const peer = this.nodes.get(peerId);
      return {
        labActorId: peerId,
        trustProfile: peer?.trustProfile ?? "owned",
        ...(peer?.running.nodeId !== undefined
          ? { nodeId: peer.running.nodeId }
          : {}),
        ...(peer?.running.baseUrl !== undefined
          ? { baseUrl: peer.running.baseUrl }
          : {}),
        // Liveness is a property of the peer, not of registry membership: a
        // node whose restart failed stays in `nodes` with isRunning false and
        // actor.status "down", and used to be reported healthy anyway.
        healthy: peer?.isRunning === true,
      };
    });
  }

  private async refreshNode(id: string): Promise<void> {
    const managed = this.nodes.get(id);
    if (!managed) return;

    const baseUrl = managed.running.baseUrl;
    const now = Date.now();
    const [health, stats, capabilities, attestation] = await Promise.all([
      fetchJson(baseUrl, "/health"),
      fetchJson(baseUrl, "/v1/stats"),
      fetchJson(baseUrl, "/v1/capabilities"),
      fetchJson(baseUrl, "/v1/attestation"),
    ]);

    let profileVerified = false;
    let publicKey: string | undefined;
    let issuedAtMs: number | undefined;
    let expiresAtMs: number | undefined;
    let models: string[] | undefined;
    let profileExecutors: string[] | undefined;
    let protocol: string | undefined;

    try {
      const profile = await fetchNodeProfile(baseUrl);
      profileVerified = true;
      publicKey = profile.publicKey;
      issuedAtMs = profile.issuedAtMs;
      expiresAtMs = profile.expiresAtMs;
      models = profile.models;
      profileExecutors = profile.executors;
      protocol = profile.protocol;
    } catch {
      profileVerified = false;
    }

    const startedAtMs =
      typeof stats?.["startedAtMs"] === "number"
        ? (stats["startedAtMs"] as number)
        : (managed.actor.startedAtMs ?? managed.createdAtMs);

    const status: "up" | "down" =
      health?.["ok"] === true || health?.["nodeId"] !== undefined ? "up" : "down";

    const next: LabNodeActor = {
      id: managed.actor.id,
      role: "node",
      label: managed.actor.label,
      color: managed.actor.color,
      status,
      createdAtMs: managed.createdAtMs,
      baseUrl,
      dataDir: managed.dataDir,
      nodeId: managed.running.nodeId,
      trustProfile: managed.trustProfile,
      executor: managed.executor,
      peerIds: [...managed.peers],
      peers: this.peerRefs(managed.peers),
      restartCount: managed.restartCount,
      inferenceActorId: managed.inferenceActorId,
      startedAtMs,
      uptimeMs: now - startedAtMs,
      sessionCount:
        typeof stats?.["sessionCount"] === "number"
          ? (stats["sessionCount"] as number)
          : (managed.actor.sessionCount ?? 0),
      peerCount:
        typeof stats?.["peerCount"] === "number"
          ? (stats["peerCount"] as number)
          : managed.peers.length,
      transport:
        stats?.["transport"] === "http" ||
        stats?.["transport"] === "libp2p" ||
        stats?.["transport"] === "both"
          ? (stats["transport"] as "http" | "libp2p" | "both")
          : "http",
      executors: Array.isArray(capabilities?.["executors"])
        ? (capabilities["executors"] as string[])
        : (profileExecutors ?? [managed.executor]),
      profileVerified,
      attestationPresent: attestation !== null,
    };

    const protocolValue =
      typeof capabilities?.["protocol"] === "string"
        ? (capabilities["protocol"] as string)
        : protocol;
    if (protocolValue !== undefined) next.protocol = protocolValue;
    if (typeof capabilities?.["toolExecuting"] === "boolean") {
      next.toolExecuting = capabilities["toolExecuting"] as boolean;
    }
    if (publicKey !== undefined) next.publicKey = publicKey;
    if (models !== undefined) next.models = models;
    if (issuedAtMs !== undefined) next.issuedAtMs = issuedAtMs;
    if (expiresAtMs !== undefined) next.expiresAtMs = expiresAtMs;
    if (managed.running.libp2pUrl !== undefined) {
      next.libp2pUrl = managed.running.libp2pUrl;
    }
    if (managed.running.libp2pUrls !== undefined) {
      next.libp2pUrls = [...managed.running.libp2pUrls];
    }
    const claims = attestation?.["claims"];
    if (claims && typeof claims === "object" && !Array.isArray(claims)) {
      const platform = (claims as Record<string, unknown>)["platform"];
      if (typeof platform === "string") next.attestationPlatform = platform;
    }

    managed.actor = next;
  }

  private refreshClient(id: string): void {
    const managed = this.clients.get(id);
    if (!managed) return;
    const gateway = this.nodes.get(managed.gatewayId);
    const next: LabClientActor = {
      id: managed.actor.id,
      role: "client",
      label: managed.actor.label,
      color: managed.actor.color,
      status: "up",
      createdAtMs: managed.createdAtMs,
      gatewayId: managed.gatewayId,
      sessionId: managed.sessionId,
      messageCount: managed.messageCount,
      turnCount: managed.turnCount,
    };
    if (managed.lastRequestId !== undefined) {
      next.lastRequestId = managed.lastRequestId;
    }
    if (managed.lastLatencyMs !== undefined) {
      next.lastLatencyMs = managed.lastLatencyMs;
    }
    if (managed.lastStage !== undefined) {
      next.lastStage = managed.lastStage;
    }
    if (managed.lastError !== undefined) {
      next.lastError = managed.lastError;
    }
    if (managed.lastPromptPreview !== undefined) {
      next.lastPromptPreview = managed.lastPromptPreview;
    }
    if (managed.lastReplyPreview !== undefined) {
      next.lastReplyPreview = managed.lastReplyPreview;
    }
    if (gateway) {
      next.gatewayNodeId = gateway.running.nodeId;
      next.gatewayBaseUrl = gateway.running.baseUrl;
      next.gatewayLabel = gateway.actor.label;
    }
    managed.actor = next;
  }

  async createNode(options: {
    label?: string;
    trustProfile?: "owned" | "public";
    executor?: "fake" | "ollama";
    peerIds?: string[];
  } = {}): Promise<LabNodeActor> {
    const trustProfile = options.trustProfile ?? "owned";
    const executor = options.executor ?? "fake";
    const peerIds = options.peerIds ?? [];

    const peers = peerIds
      .map((id) => this.nodes.get(id))
      .filter((n): n is ManagedNode => n !== undefined)
      .map((n) => ({
        baseUrl: n.running.baseUrl,
        trustProfile: n.trustProfile,
      }));

    const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-lab-node-"));
    let running: RunningNode;
    try {
      running = await this.startNodeForLab({
        host: "127.0.0.1",
        port: 0,
        dataDir,
        executor,
        peers,
        insecure: true,
      });
    } catch (error) {
      await rm(dataDir, { recursive: true, force: true });
      throw error;
    }
    this.dataDirs.push(dataDir);

    const short = running.nodeId.replace(/^node_/, "").slice(0, 8);
    const actorId = `node_${short}`;
    const label = options.label ?? `Node ${short.slice(0, 4)}`;
    const createdAtMs = Date.now();
    const infId = `inf_${actorId}`;

    const actor: LabNodeActor = {
      id: actorId,
      role: "node",
      label,
      color: colorForId(actorId),
      status: "up",
      createdAtMs,
      baseUrl: running.baseUrl,
      nodeId: running.nodeId,
      trustProfile,
      executor,
      peerIds,
      peers: this.peerRefs(peerIds),
      dataDir,
      restartCount: 0,
      inferenceActorId: infId,
      transport: "http",
      startedAtMs: createdAtMs,
      uptimeMs: 0,
      sessionCount: 0,
      peerCount: peerIds.length,
      executors: [executor],
    };

    this.nodes.set(actorId, {
      actor,
      running,
      dataDir,
      peers: peerIds,
      trustProfile,
      executor,
      createdAtMs,
      restartCount: 0,
      isRunning: true,
      inferenceActorId: infId,
    });

    this.bus.emit({
      kind: "actor.up",
      actorId,
      role: "node",
      label,
      at: Date.now(),
    });

    const infActor: LabInferenceActor = {
      id: infId,
      role: "inference",
      label: `${executor} @ ${label}`,
      color: colorForId(infId),
      status: "up",
      createdAtMs,
      executor,
    };
    this.inferences.set(infId, { actor: infActor, nodeId: actorId });
    this.bus.emit({
      kind: "actor.up",
      actorId: infId,
      role: "inference",
      label: infActor.label,
      at: Date.now(),
    });

    await this.refreshNode(actorId);
    return this.nodes.get(actorId)!.actor;
  }

  async stopNode(id: string): Promise<void> {
    const managed = this.nodes.get(id);
    if (!managed) throw new Error(`unknown node: ${id}`);

    await managed.running.stop();
    managed.isRunning = false;
    await rm(managed.dataDir, { recursive: true, force: true });
    this.releaseDataDir(managed.dataDir);

    const inf = this.inferences.get(managed.inferenceActorId);
    if (inf) {
      this.inferences.delete(managed.inferenceActorId);
      this.bus.emit({
        kind: "actor.down",
        actorId: managed.inferenceActorId,
        role: "inference",
        at: Date.now(),
      });
    }

    this.nodes.delete(id);
    this.bus.emit({
      kind: "actor.down",
      actorId: id,
      role: "node",
      at: Date.now(),
    });
  }

  async restartNode(id: string): Promise<LabNodeActor> {
    const managed = this.nodes.get(id);
    if (!managed) throw new Error(`unknown node: ${id}`);
    const port = Number(new URL(managed.running.baseUrl).port);
    const peers = managed.peers
      .map((peerId) => this.nodes.get(peerId))
      .filter((peer): peer is ManagedNode => peer !== undefined)
      .map((peer) => ({
        baseUrl: peer.running.baseUrl,
        trustProfile: peer.trustProfile,
      }));

    if (managed.isRunning) {
      await managed.running.stop();
      managed.isRunning = false;
    }
    try {
      managed.running = await this.startNodeForLab({
        host: "127.0.0.1",
        port,
        dataDir: managed.dataDir,
        executor: managed.executor,
        peers,
        insecure: true,
      });
      managed.isRunning = true;
    } catch (error) {
      // The restart failed: the node is not running, and everything derived
      // from liveness must agree with that.
      managed.isRunning = false;
      managed.actor = { ...managed.actor, status: "down" };
      throw error;
    }

    managed.restartCount += 1;
    await this.refreshNode(id);
    managed.actor = { ...managed.actor, restartCount: managed.restartCount };
    return managed.actor;
  }

  createClient(options: { gatewayId?: string; label?: string } = {}): LabClientActor {
    const gatewayId =
      options.gatewayId ??
      [...this.nodes.keys()][0] ??
      (() => {
        throw new Error("create a node before creating a client");
      })();
    if (!this.nodes.has(gatewayId)) {
      throw new Error(`unknown gateway node: ${gatewayId}`);
    }

    const gateway = this.nodes.get(gatewayId)!;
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
    this.bus.emit({
      kind: "actor.up",
      actorId,
      role: "client",
      label,
      at: Date.now(),
    });
    return actor;
  }

  stopClient(id: string): void {
    const managed = this.clients.get(id);
    if (!managed) throw new Error(`unknown client: ${id}`);
    this.clients.delete(id);
    this.bus.emit({
      kind: "actor.down",
      actorId: id,
      role: "client",
      at: Date.now(),
    });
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
    const inference = this.inferences.get(
      this.nodes.get(executeOn)?.inferenceActorId ?? "",
    );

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
        to: inference.actor.id,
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
          from: inference.actor.id,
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

      this.refreshClient(clientId);
      await this.refreshNode(client.gatewayId);
      if (workerId) await this.refreshNode(workerId);

      return { reply, requestId, actor: this.clients.get(clientId)!.actor };
    } catch (error) {
      const code =
        error instanceof NodeRejectedError
          ? error.code
          : (error as Error).message;
      client.lastError = code;
      client.lastLatencyMs = Date.now() - t0;
      client.lastStage = "deny";
      this.refreshClient(clientId);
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
    const ownedNodes = [...this.nodes.values()].filter((node) => node.trustProfile === "owned");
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
    for (const id of [...this.clients.keys()]) {
      this.stopClient(id);
    }
    for (const id of [...this.nodes.keys()]) {
      await this.stopNode(id);
    }
    while (this.dataDirs.length > 0) {
      const dir = this.dataDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  }
}

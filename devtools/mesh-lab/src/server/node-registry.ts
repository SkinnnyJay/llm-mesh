import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type RunningNode, startNode } from "mesh-node";
import { newNodeActor, peerRefsFor, probeNodeActor } from "./actors.js";
import { defined } from "./defined.js";
import {
  colorForId,
  type LabEventBus,
  type LabExecutor,
  type LabInferenceActor,
  type LabLink,
  type LabNodeActor,
  type LabPeerRef,
  type TrustProfile,
} from "./events.js";
import { LOOPBACK_HOST } from "./lab-host.js";
import type { ManagedInference, ManagedNode } from "./state.js";

const SHORT_ID_CHARS = 8;
const LABEL_ID_CHARS = 4;

const EPHEMERAL_PORT = 0;

export interface CreateNodeOptions {
  label?: string;
  trustProfile?: TrustProfile;
  executor?: LabExecutor;
  peerIds?: string[];
}

export class NodeRegistry {
  private readonly nodes = new Map<string, ManagedNode>();
  private readonly inferences = new Map<string, ManagedInference>();
  private readonly dataDirs: string[] = [];

  constructor(
    private readonly bus: LabEventBus,
    private readonly startNodeForLab: typeof startNode = startNode,
  ) {}

  /** Read-only view for the actor builders, which read peers by id. */
  get managed(): Map<string, ManagedNode> {
    return this.nodes;
  }

  has(id: string): boolean {
    return this.nodes.has(id);
  }

  get(id: string): ManagedNode | undefined {
    return this.nodes.get(id);
  }

  values(): ManagedNode[] {
    return [...this.nodes.values()];
  }

  firstId(): string | undefined {
    return [...this.nodes.keys()][0];
  }

  /** Node actors and the inference actor each one owns. */
  actors(): (LabNodeActor | LabInferenceActor)[] {
    return [
      ...this.values().map((node) => node.actor),
      ...[...this.inferences.values()].map((inference) => inference.actor),
    ];
  }

  actorFor(id: string): LabNodeActor | LabInferenceActor | undefined {
    return this.nodes.get(id)?.actor ?? this.inferences.get(id)?.actor;
  }

  /** Peer edges between known nodes, plus each node's edge to its executor. */
  links(): LabLink[] {
    const links: LabLink[] = [];
    for (const node of this.values()) {
      for (const peerActorId of node.peers) {
        if (!this.nodes.has(peerActorId)) continue;
        links.push({
          id: `peer:${node.actor.id}:${peerActorId}`,
          from: node.actor.id,
          to: peerActorId,
          kind: "peer",
        });
      }
      const inference = this.inferences.get(node.inferenceActorId);
      if (inference === undefined) continue;
      links.push({
        id: `inf:${node.actor.id}:${inference.actor.id}`,
        from: node.actor.id,
        to: inference.actor.id,
        kind: "inference",
      });
    }
    return links;
  }

  /** The inference actor a node owns, if the node is still registered. */
  inferenceForNode(nodeActorId: string): LabInferenceActor | undefined {
    const nodeInferenceId = this.nodes.get(nodeActorId)?.inferenceActorId;
    return nodeInferenceId === undefined ? undefined : this.inferences.get(nodeInferenceId)?.actor;
  }

  peerRefs(peerIds: string[]): LabPeerRef[] {
    return peerRefsFor(this.nodes, peerIds);
  }

  async refresh(id: string): Promise<void> {
    const managed = this.nodes.get(id);
    if (managed === undefined) return;
    managed.actor = await probeNodeActor(managed, this.nodes);
  }

  async create(options: CreateNodeOptions = {}): Promise<LabNodeActor> {
    const executor = options.executor ?? "fake";
    const peerIds = options.peerIds ?? [];

    const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-lab-node-"));
    let running: RunningNode;
    try {
      running = await this.startNodeForLab({
        host: LOOPBACK_HOST,
        port: EPHEMERAL_PORT,
        dataDir,
        executor,
        peers: this.peerAddresses(peerIds),
        insecure: true,
      });
    } catch (error) {
      await rm(dataDir, { recursive: true, force: true });
      throw error;
    }
    this.dataDirs.push(dataDir);

    const managed = this.register(running, dataDir, options);
    await this.refresh(managed.actor.id);
    return defined(this.nodes.get(managed.actor.id)).actor;
  }

  /** Records a freshly started node and announces it and its inference actor. */
  private register(running: RunningNode, dataDir: string, options: CreateNodeOptions): ManagedNode {
    const trustProfile = options.trustProfile ?? "owned";
    const executor = options.executor ?? "fake";
    const peerIds = options.peerIds ?? [];
    const short = running.nodeId.replace(/^node_/, "").slice(0, SHORT_ID_CHARS);
    const actorId = `node_${short}`;
    const label = options.label ?? `Node ${short.slice(0, LABEL_ID_CHARS)}`;
    const createdAtMs = Date.now();
    const inferenceActorId = `inf_${actorId}`;

    const actor = newNodeActor({
      id: actorId,
      label,
      createdAtMs,
      running,
      dataDir,
      trustProfile,
      executor,
      peerIds,
      peers: this.peerRefs(peerIds),
      inferenceActorId,
    });
    const managed: ManagedNode = {
      actor,
      running,
      dataDir,
      peers: peerIds,
      trustProfile,
      executor,
      createdAtMs,
      restartCount: 0,
      isRunning: true,
      inferenceActorId,
    };
    this.nodes.set(actorId, managed);
    this.bus.emit({ kind: "actor.up", actorId, role: "node", label, at: Date.now() });

    this.addInference(inferenceActorId, actorId, executor, label, createdAtMs);
    return managed;
  }

  async stop(id: string): Promise<void> {
    const managed = this.requireNode(id);

    await managed.running.stop();
    managed.isRunning = false;
    await rm(managed.dataDir, { recursive: true, force: true });
    this.releaseDataDir(managed.dataDir);

    this.removeInference(managed.inferenceActorId);
    this.nodes.delete(id);
    this.bus.emit({ kind: "actor.down", actorId: id, role: "node", at: Date.now() });
  }

  async restart(id: string): Promise<LabNodeActor> {
    const managed = this.requireNode(id);
    const port = Number(new URL(managed.running.baseUrl).port);

    if (managed.isRunning) {
      await managed.running.stop();
      managed.isRunning = false;
    }
    try {
      managed.running = await this.startNodeForLab({
        host: LOOPBACK_HOST,
        port,
        dataDir: managed.dataDir,
        executor: managed.executor,
        peers: this.peerAddresses(managed.peers),
        insecure: true,
      });
      managed.isRunning = true;
    } catch (error) {
      managed.isRunning = false;
      managed.actor = { ...managed.actor, status: "down" };
      throw error;
    }

    managed.restartCount += 1;
    await this.refresh(id);
    managed.actor = { ...managed.actor, restartCount: managed.restartCount };
    return managed.actor;
  }

  /** Stops every node, leaving no temp directory behind. */
  async stopAll(): Promise<void> {
    for (const id of [...this.nodes.keys()]) {
      await this.stop(id).catch(() => undefined);
    }
    for (const dataDir of this.dataDirs.splice(0)) {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private requireNode(id: string): ManagedNode {
    const managed = this.nodes.get(id);
    if (managed === undefined) throw new Error(`unknown node: ${id}`);
    return managed;
  }

  private peerAddresses(
    peerIds: readonly string[],
  ): { baseUrl: string; trustProfile: TrustProfile }[] {
    return peerIds
      .map((peerId) => this.nodes.get(peerId))
      .filter((peer): peer is ManagedNode => peer !== undefined)
      .map((peer) => ({
        baseUrl: peer.running.baseUrl,
        trustProfile: peer.trustProfile,
      }));
  }

  private addInference(
    inferenceActorId: string,
    nodeId: string,
    executor: LabExecutor,
    nodeLabel: string,
    createdAtMs: number,
  ): void {
    const actor: LabInferenceActor = {
      id: inferenceActorId,
      role: "inference",
      label: `${executor} @ ${nodeLabel}`,
      color: colorForId(inferenceActorId),
      status: "up",
      createdAtMs,
      executor,
    };
    this.inferences.set(inferenceActorId, { actor, nodeId });
    this.bus.emit({
      kind: "actor.up",
      actorId: inferenceActorId,
      role: "inference",
      label: actor.label,
      at: Date.now(),
    });
  }

  private removeInference(inferenceActorId: string): void {
    if (!this.inferences.delete(inferenceActorId)) return;
    this.bus.emit({
      kind: "actor.down",
      actorId: inferenceActorId,
      role: "inference",
      at: Date.now(),
    });
  }

  private releaseDataDir(dataDir: string): void {
    const index = this.dataDirs.indexOf(dataDir);
    if (index >= 0) this.dataDirs.splice(index, 1);
  }
}

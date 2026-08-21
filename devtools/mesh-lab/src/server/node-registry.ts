/**
 * The nodes the lab supervises, and the inference actor each one owns.
 *
 * Inference actors are not a third registry: one is created with its node and
 * deleted with it, and its whole identity is `inf_${nodeActorId}`. Keeping them
 * here is what makes that lifetime impossible to get wrong.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startNode, type RunningNode } from "mesh-node";
import {
  colorForId,
  type LabEventBus,
  type LabInferenceActor,
  type LabExecutor,
  type LabLink,
  type LabNodeActor,
  type LabPeerRef,
  type TrustProfile,
} from "./events.js";
import { peerRefsFor, probeNodeActor } from "./actors.js";
import type { ManagedInference, ManagedNode } from "./state.js";

/** Every lab node binds an ephemeral loopback port; nothing here is reachable. */
const LAB_HOST = "127.0.0.1";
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
    return nodeInferenceId === undefined
      ? undefined
      : this.inferences.get(nodeInferenceId)?.actor;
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
    const trustProfile = options.trustProfile ?? "owned";
    const executor = options.executor ?? "fake";
    const peerIds = options.peerIds ?? [];

    const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-lab-node-"));
    let running: RunningNode;
    try {
      running = await this.startNodeForLab({
        host: LAB_HOST,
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

    const short = running.nodeId.replace(/^node_/, "").slice(0, 8);
    const actorId = `node_${short}`;
    const label = options.label ?? `Node ${short.slice(0, 4)}`;
    const createdAtMs = Date.now();
    const inferenceActorId = `inf_${actorId}`;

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
      inferenceActorId,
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
      inferenceActorId,
    });
    this.bus.emit({ kind: "actor.up", actorId, role: "node", label, at: Date.now() });

    this.addInference(inferenceActorId, actorId, executor, label, createdAtMs);

    await this.refresh(actorId);
    return this.nodes.get(actorId)!.actor;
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
        host: LAB_HOST,
        port,
        dataDir: managed.dataDir,
        executor: managed.executor,
        peers: this.peerAddresses(managed.peers),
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

  /** Peers as mesh-node wants them: a dialable url plus how it is trusted. */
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

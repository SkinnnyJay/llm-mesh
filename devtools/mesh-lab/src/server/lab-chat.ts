import { randomUUID } from "node:crypto";
import { defined } from "@mesh/domain";
import { chat, NodeRejectedError } from "mesh-client";
import type { ClientRegistry } from "./client-registry.js";
import { type LabActor, type LabEventBus, previewText } from "./events.js";
import type { NodeRegistry } from "./node-registry.js";
import type { ManagedClient, ManagedNode } from "./state.js";

const REQUEST_ID_CHARS = 10;

export interface LabChatContext {
  bus: LabEventBus;
  nodes: NodeRegistry;
  clients: ClientRegistry;
}

/** Who carries one chat turn, and the request it is known by. */
interface Turn {
  clientId: string;
  client: ManagedClient;
  gateway: ManagedNode;
  workerId: string | undefined;
  executeOn: string;
  requestId: string;
  startedAtMs: number;
}

type Stage = "handshake" | "forward" | "admit" | "stream" | "checkpoint" | "deny";

function wire(
  context: LabChatContext,
  turn: Turn,
  stage: Stage,
  [from, to]: [string, string],
  preview?: string,
): void {
  context.bus.emit({
    kind: "wire",
    from,
    to,
    stage,
    requestId: turn.requestId,
    ...(preview === undefined ? {} : { preview }),
    at: Date.now(),
  });
}

function planTurn(context: LabChatContext, clientId: string): Turn {
  const client = context.clients.get(clientId);
  if (!client) throw new Error(`unknown client: ${clientId}`);
  const gateway = context.nodes.get(client.gatewayId);
  if (!gateway) throw new Error(`gateway gone: ${client.gatewayId}`);

  const peerIds = gateway.peers.filter((id) => context.nodes.get(id)?.isRunning === true);
  const workerId = peerIds[0];
  return {
    clientId,
    client,
    gateway,
    workerId,
    executeOn: workerId ?? client.gatewayId,
    requestId: `req_${randomUUID().slice(0, REQUEST_ID_CHARS)}`,
    startedAtMs: Date.now(),
  };
}

/** Animates the outbound half: handshake, forward, admit, then the call into inference. */
function announceRequest(context: LabChatContext, turn: Turn, message: string): void {
  const { client, clientId, workerId, executeOn } = turn;
  const preview = previewText(message);

  client.lastRequestId = turn.requestId;
  client.lastPromptPreview = preview;
  delete client.lastError;
  client.lastStage = "handshake";
  client.messageCount += 1;
  wire(context, turn, "handshake", [clientId, client.gatewayId], preview);

  if (workerId && workerId !== client.gatewayId) {
    client.lastStage = "forward";
    wire(context, turn, "forward", [client.gatewayId, workerId]);
  }

  client.lastStage = "admit";
  wire(context, turn, "admit", [clientId, client.gatewayId]);

  const inference = context.nodes.inferenceForNode(executeOn);
  if (inference) {
    client.lastStage = "stream";
    wire(context, turn, "stream", [executeOn, inference.id]);
  }
}

function announceReply(context: LabChatContext, turn: Turn, reply: string): void {
  const { client, clientId, executeOn } = turn;
  const inference = context.nodes.inferenceForNode(executeOn);
  const preview = previewText(reply);
  client.lastReplyPreview = preview;
  client.lastLatencyMs = Date.now() - turn.startedAtMs;
  client.turnCount += 1;
  client.lastStage = "checkpoint";
  delete client.lastError;

  if (inference) wire(context, turn, "stream", [inference.id, executeOn], preview);
  wire(context, turn, "stream", [client.gatewayId, clientId], preview);
  const back = client.gatewayId === executeOn ? clientId : client.gatewayId;
  wire(context, turn, "checkpoint", [executeOn, back]);
}

function announceRefusal(context: LabChatContext, turn: Turn, error: unknown): void {
  const { client, clientId } = turn;
  const code = error instanceof NodeRejectedError ? error.code : (error as Error).message;
  client.lastError = code;
  client.lastLatencyMs = Date.now() - turn.startedAtMs;
  client.lastStage = "deny";
  context.clients.refresh(clientId);
  wire(context, turn, "deny", [client.gatewayId, clientId], code);
}

export async function runLabChat(
  context: LabChatContext,
  clientId: string,
  message: string,
  privateWork: boolean,
): Promise<{ reply: string; requestId: string; actor: LabActor }> {
  const turn = planTurn(context, clientId);
  const { client, gateway, workerId, requestId } = turn;
  announceRequest(context, turn, message);

  try {
    const reply = await chat({
      url: gateway.running.baseUrl,
      message,
      sessionId: client.sessionId,
      private: privateWork,
    });
    announceReply(context, turn, reply);

    context.clients.refresh(clientId);
    await context.nodes.refresh(client.gatewayId);
    if (workerId) await context.nodes.refresh(workerId);

    return { reply, requestId, actor: defined(context.clients.get(clientId)).actor };
  } catch (error) {
    announceRefusal(context, turn, error);
    throw error;
  }
}

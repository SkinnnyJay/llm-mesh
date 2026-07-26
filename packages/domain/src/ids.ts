import type { Brand } from "./brand.js";

export type NodeId = Brand<string, "NodeId">;
export type SessionId = Brand<string, "SessionId">;
export type RequestId = Brand<string, "RequestId">;
export type MessageId = Brand<string, "MessageId">;

export function asNodeId(value: string): NodeId {
  return value as NodeId;
}
export function asSessionId(value: string): SessionId {
  return value as SessionId;
}
export function asRequestId(value: string): RequestId {
  return value as RequestId;
}
export function asMessageId(value: string): MessageId {
  return value as MessageId;
}

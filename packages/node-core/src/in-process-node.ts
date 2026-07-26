import {
  MeshErrorCode,
  publicError,
  type PublicMeshError,
  type RequestId,
  type SessionId,
} from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import type { SessionStore } from "@mesh/sessions";
import type { ExecutionEvent, Envelope } from "@mesh/protocol";
import type { Executor } from "./executor.js";
import { admitEnvelope } from "./admission.js";
import type { ReplayMemory } from "./replay-memory.js";

export interface InProcessNodeOptions {
  identity: IdentityProvider;
  executor: Executor;
  replayMemory: ReplayMemory;
  sessionStore: SessionStore;
  clock?: () => number;
}

export interface HandleOptions {
  resumeFromSequence?: number;
  signal?: AbortSignal;
}

export interface InProcessNode {
  handle(
    envelope: Envelope,
    options?: HandleOptions,
  ): AsyncIterable<ExecutionEvent>;
}

export function createInProcessNode(
  options: InProcessNodeOptions,
): InProcessNode {
  const historyByRequestId = new Map<string, readonly ExecutionEvent[]>();

  return {
    handle(envelope, handleOptions = {}) {
      return handleEnvelope(
        envelope,
        handleOptions,
        options,
        historyByRequestId,
      );
    },
  };
}

function isResumeWithCache(
  resumeFromSequence: number | undefined,
  requestId: string,
  historyByRequestId: Map<string, readonly ExecutionEvent[]>,
): boolean {
  return resumeFromSequence !== undefined && historyByRequestId.has(requestId);
}

async function* handleEnvelope(
  envelope: Envelope,
  handleOptions: HandleOptions,
  options: InProcessNodeOptions,
  historyByRequestId: Map<string, readonly ExecutionEvent[]>,
): AsyncIterable<ExecutionEvent> {
  const skipReplay = isResumeWithCache(
    handleOptions.resumeFromSequence,
    envelope.requestId as string,
    historyByRequestId,
  );

  const admitted = await admitEnvelope(envelope, {
    identity: options.identity,
    replayMemory: options.replayMemory,
    skipReplay,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  if (!admitted.ok) {
    yield failureEvent(envelope.requestId, admitted.error);
    return;
  }

  if (isResumeWithCache(handleOptions.resumeFromSequence, admitted.value.requestId, historyByRequestId)) {
    const cachedEvents = historyByRequestId.get(admitted.value.requestId)!;
    for (const event of cachedEvents) {
      if (event.sequence > handleOptions.resumeFromSequence!) {
        yield event;
      }
    }
    return;
  }

  await options.replayMemory.remember(
    admitted.value.sender,
    admitted.value.messageId,
    admitted.value.expiresAtMs,
  );

  const events: ExecutionEvent[] = [];
  const assistantTokens: string[] = [];
  for await (const event of options.executor.execute({
    requestId: admitted.value.requestId as RequestId,
    prompt: admitted.value.payload.prompt,
    ...(handleOptions.signal === undefined
      ? {}
      : { signal: handleOptions.signal }),
  })) {
    events.push(event);
    if (event.type === "token") {
      assistantTokens.push(event.text);
    }

    if (
      handleOptions.resumeFromSequence === undefined ||
      event.sequence > handleOptions.resumeFromSequence
    ) {
      yield event;
    }
  }

  historyByRequestId.set(admitted.value.requestId, events);
  const persisted = await persistSession(
    admitted.value.requestId,
    admitted.value.sessionId as SessionId,
    admitted.value.payload.prompt,
    assistantTokens.join(" "),
    admitted.value.policyDigest,
    options,
  );
  if (persisted !== null) {
    yield persisted;
  }
}

async function persistSession(
  requestId: string,
  sessionId: SessionId,
  prompt: string,
  assistantText: string,
  policyDigest: string,
  options: InProcessNodeOptions,
): Promise<ExecutionEvent | null> {
  const current = await options.sessionStore.get(sessionId);
  const record = {
    sessionId,
    version: (current?.version ?? 0) + 1,
    policyDigest,
    recentMessages: [
      ...(current?.recentMessages ?? []),
      { role: "user" as const, text: prompt },
      { role: "assistant" as const, text: assistantText },
    ],
    updatedAtMs: options.clock?.() ?? Date.now(),
  };
  const saved = await options.sessionStore.put(record, current?.version ?? 0);
  if (saved.ok) {
    return null;
  }

  return failureEvent(
    requestId,
    publicError(MeshErrorCode.Conflict, "session persistence failed"),
  );
}

function failureEvent(
  requestId: string,
  error: PublicMeshError,
): ExecutionEvent {
  return {
    requestId,
    sequence: 0,
    type: "failed",
    error,
  };
}

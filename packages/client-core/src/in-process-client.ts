import {
  asMessageId,
  asRequestId,
  asSessionId,
  type MessageId,
  type RequestId,
  type SessionId,
} from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import type { InProcessNode } from "@mesh/node-core";
import {
  canonicalBytes,
  computePolicyDigest,
  MAX_ENVELOPE_LIFETIME_MS,
  type DataPolicy,
  type Envelope,
  type ExecutionEvent,
  type SignableEnvelope,
} from "@mesh/protocol";
import type { ClientJournal, ClientJournalRecord } from "./journal.js";

export interface InProcessClientOptions {
  identity: IdentityProvider;
  journal: ClientJournal;
  node: InProcessNode;
  sessionId?: SessionId;
  clock?: () => number;
  expiresInMs?: number;
}

export interface ChatOptions {
  policy?: DataPolicy;
  signal?: AbortSignal;
}

export interface InProcessClient {
  readonly sessionId: SessionId;
  chat(text: string, options?: ChatOptions): AsyncIterable<ExecutionEvent>;
}

export function createInProcessClient(
  options: InProcessClientOptions,
): InProcessClient {
  // Nodes refuse a longer lifetime (ADR 0024); failing here names the cause
  // instead of every request coming back POLICY_DENY.
  const { expiresInMs } = options;
  if (
    expiresInMs !== undefined &&
    (!Number.isInteger(expiresInMs) || expiresInMs < 1 || expiresInMs > MAX_ENVELOPE_LIFETIME_MS)
  ) {
    throw new RangeError(
      `expiresInMs must be an integer from 1 to ${MAX_ENVELOPE_LIFETIME_MS}`,
    );
  }
  const sessionId = options.sessionId ?? asSessionId("session_1");
  let sequence = 0;

  return {
    sessionId,
    chat(text, chatOptions = {}) {
      return streamChat(
        text,
        chatOptions,
        options,
        sessionId,
        () => nextIds(++sequence),
      );
    },
  };
}

async function* streamChat(
  text: string,
  chatOptions: ChatOptions,
  options: InProcessClientOptions,
  sessionId: SessionId,
  createIds: () => { messageId: MessageId; requestId: RequestId; nonce: string },
): AsyncIterable<ExecutionEvent> {
  const journalRecord = await options.journal.get(sessionId);
  const pending = journalRecord?.pending ?? null;

  if (pending !== null && pending.prompt !== text) {
    throw new Error("session already has a pending request");
  }

  const envelope =
    pending?.envelope ??
    (await createSignedEnvelope(text, chatOptions.policy ?? { localOnly: false }, options, sessionId, createIds));
  const lastAckedSequence =
    pending === null ? null : (journalRecord?.lastAckedSequence ?? null);
  let lastCheckpoint = journalRecord?.lastCheckpoint ?? null;
  await options.journal.put({
    sessionId,
    lastAckedSequence,
    pending: { envelope, prompt: text },
    lastCheckpoint,
  });

  // Trailing events (such as `checkpoint`) may follow the terminal event, and
  // must not resurrect the pending request.
  let settled = false;
  for await (const event of options.node.handle(envelope, {
    ...(lastAckedSequence === null
      ? {}
      : { resumeFromSequence: lastAckedSequence }),
    ...(chatOptions.signal === undefined ? {} : { signal: chatOptions.signal }),
  })) {
    settled ||= event.type === "completed" || event.type === "failed";
    if (event.type === "checkpoint") {
      // The event carries only a digest; the blob comes from the node itself.
      lastCheckpoint = options.node.exportCheckpoint(sessionId);
    }
    const updatedRecord = {
      sessionId,
      lastAckedSequence: event.sequence,
      pending: settled ? null : { envelope, prompt: text },
      lastCheckpoint,
    } satisfies ClientJournalRecord;
    await options.journal.put(updatedRecord);
    yield event;
  }
}

async function createSignedEnvelope(
  text: string,
  policy: DataPolicy,
  options: InProcessClientOptions,
  sessionId: SessionId,
  createIds: () => { messageId: MessageId; requestId: RequestId; nonce: string },
): Promise<Envelope> {
  const ids = createIds();
  const sender = await options.identity.getNodeId();
  const senderPublicKey = await options.identity.getPublicKey();
  const signableEnvelope: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: ids.messageId,
    sender,
    senderPublicKey: bytesToHex(senderPublicKey),
    payloadType: "chat",
    issuedAtMs: options.clock?.() ?? Date.now(),
    expiresAtMs: (options.clock?.() ?? Date.now()) + (options.expiresInMs ?? 60_000),
    nonce: ids.nonce,
    sessionId,
    requestId: ids.requestId,
    policyDigest: await computePolicyDigest(policy),
    payload: {
      prompt: text,
      policy,
    },
  };
  const signature = await options.identity.sign(canonicalBytes(signableEnvelope));

  return {
    ...signableEnvelope,
    signature: bytesToHex(signature),
  };
}

function nextIds(sequence: number): {
  messageId: MessageId;
  requestId: RequestId;
  nonce: string;
} {
  return {
    messageId: asMessageId(`message_${sequence}`),
    requestId: asRequestId(`request_${sequence}`),
    nonce: `nonce_${sequence}`,
  };
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

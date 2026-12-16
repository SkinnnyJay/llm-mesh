import { asRequestId, asSessionId, ED25519_KEY_BYTES, MS_PER_MINUTE } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import { createFakeExecutor, createInProcessNode, createMemoryReplayMemory } from "@mesh/node-core";
import {
  canonicalBytes,
  canonicalGrantBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type IncomingExecuteHandler,
  type PeerTransport,
  type SignableEnvelope,
  type SignableGrant,
  type SignedGrant,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";

const GRANT_ROOT_SEED_START = 201;
const NODE_SEED_START = 101;
const GRANT_TTL_MS = 60 * MS_PER_MINUTE;

const CLOCK = 1_000;
const GRANT_ROOT_SEED = Uint8Array.from(
  { length: ED25519_KEY_BYTES },
  (_, i) => i + GRANT_ROOT_SEED_START,
);
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const NODE_SEED = Uint8Array.from({ length: ED25519_KEY_BYTES }, (_, i) => i + NODE_SEED_START);

/**
 * A listener and a dialer for the transport under test. They may be the same
 * instance for transports that can dial themselves, but libp2p-style transports
 * refuse self-dial and need two nodes.
 */
export interface PeerTransportPair {
  listener: PeerTransport;
  dialer: PeerTransport;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export async function buildGrant(): Promise<SignedGrant> {
  const root = await createIdentityFromSeed(GRANT_ROOT_SEED);
  const subject = await createIdentityFromSeed(CLIENT_SEED);
  const signable: SignableGrant = {
    protocol: "mesh/1",
    type: "grant",
    subjectPublicKey: hex(await subject.getPublicKey()),
    scopes: { executors: ["fake"], checkpointPush: false },
    issuerPublicKey: hex(await root.getPublicKey()),
    issuedAtMs: CLOCK,
    expiresAtMs: CLOCK + GRANT_TTL_MS,
  };
  return { ...signable, signature: hex(await root.sign(canonicalGrantBytes(signable))) };
}

export async function buildEnvelope(
  prompt: string,
  suffix: string,
  grant?: SignedGrant,
): Promise<Envelope> {
  const senderIdentity = await createIdentityFromSeed(CLIENT_SEED);
  const policy = { localOnly: false };
  const base: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: `msg_${suffix}`,
    sender: await senderIdentity.getNodeId(),
    senderPublicKey: hex(await senderIdentity.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: CLOCK,
    expiresAtMs: CLOCK + MS_PER_MINUTE,
    nonce: `nonce_${suffix}`,
    sessionId: asSessionId("session_contract"),
    requestId: asRequestId(`req_${suffix}`),
    policyDigest: await computePolicyDigest(policy),
    ...(grant === undefined ? {} : { grant }),
    payload: { prompt, policy },
  };
  const signature = await senderIdentity.sign(canonicalBytes(base));
  return { ...base, signature: hex(signature) };
}

export async function makeNodeHandler(): Promise<IncomingExecuteHandler> {
  const node = createInProcessNode({
    identity: await createIdentityFromSeed(NODE_SEED),
    executor: createFakeExecutor(),
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: () => CLOCK,
  });
  return (envelope, options) => node.handle(envelope, options);
}

export async function collect(source: AsyncIterable<ExecutionEvent>): Promise<ExecutionEvent[]> {
  const events: ExecutionEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

/** A handler that accepts and then waits to be aborted. */
export function hangingHandler(): {
  handler: IncomingExecuteHandler;
  wasAborted: () => boolean;
} {
  let aborted = false;
  const handler: IncomingExecuteHandler = async function* (envelope, options) {
    yield { requestId: envelope.requestId, sequence: 0, type: "accepted" };
    await new Promise<void>((resolve) => {
      options?.signal?.addEventListener("abort", () => {
        aborted = true;
        resolve();
      });
    });
  };
  return { handler, wasAborted: () => aborted };
}

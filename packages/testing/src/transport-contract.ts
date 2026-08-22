import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import { createInProcessNode, createMemoryReplayMemory } from "@mesh/node-core";
import {
  canonicalBytes,
  canonicalGrantBytes,
  computePolicyDigest,
  type Envelope,
  type SignableGrant,
  type SignedGrant,
  type SignableEnvelope,
  type ExecutionEvent,
  type IncomingExecuteHandler,
  type PeerTransport,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeExecutor } from "./fake-executor.js";

const CLOCK = 1_000;
const GRANT_ROOT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 201);
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);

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

async function buildGrant(): Promise<SignedGrant> {
  const root = await createIdentityFromSeed(GRANT_ROOT_SEED);
  const subject = await createIdentityFromSeed(CLIENT_SEED);
  const signable: SignableGrant = {
    protocol: "mesh/1",
    type: "grant",
    subjectPublicKey: hex(await subject.getPublicKey()),
    scopes: { executors: ["fake"], checkpointPush: false },
    issuerPublicKey: hex(await root.getPublicKey()),
    issuedAtMs: CLOCK,
    expiresAtMs: CLOCK + 3_600_000,
  };
  return { ...signable, signature: hex(await root.sign(canonicalGrantBytes(signable))) };
}

async function buildEnvelope(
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
    expiresAtMs: CLOCK + 60_000,
    nonce: `nonce_${suffix}`,
    sessionId: asSessionId("session_contract"),
    requestId: asRequestId(`req_${suffix}`),
    policyDigest: await computePolicyDigest(policy),
    ...(grant === undefined ? {} : { grant }),
    payload: { prompt, policy },
  };
  const signature = await senderIdentity.sign(
    canonicalBytes(base),
  );
  return { ...base, signature: hex(signature) };
}

async function makeNodeHandler(): Promise<IncomingExecuteHandler> {
  const node = createInProcessNode({
    identity: await createIdentityFromSeed(NODE_SEED),
    executor: createFakeExecutor(),
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: () => CLOCK,
  });
  return (envelope, options) => node.handle(envelope, options);
}

async function collect(source: AsyncIterable<ExecutionEvent>): Promise<ExecutionEvent[]> {
  const events: ExecutionEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

/**
 * Behavioural contract every {@link PeerTransport} adapter must satisfy: it
 * must carry an envelope to a handler without mutating it (a signing node
 * rejects any tampering) and must forward the resume cursor.
 */
export function describePeerTransportContract(
  name: string,
  factory: () => Promise<PeerTransportPair>,
): void {
  describe(`PeerTransport contract: ${name}`, () => {
    const open: PeerTransport[] = [];

    async function pair(): Promise<PeerTransportPair> {
      const created = await factory();
      open.push(created.listener, created.dialer);
      return created;
    }

    afterEach(async () => {
      while (open.length > 0) {
        await open.pop()!.close();
      }
    });

    it("carries PING! to a signing node and streams PONG! back", async () => {
      const { listener, dialer } = await pair();
      const { baseUrl } = await listener.listen(await makeNodeHandler());
      const connection = await dialer.dial(baseUrl);

      const events = await collect(
        connection.execute(await buildEnvelope("PING!", "contract_ping")),
      );

      expect(events).toMatchObject([
        { requestId: "req_contract_ping", sequence: 0, type: "accepted" },
        { requestId: "req_contract_ping", sequence: 1, type: "token", text: "PONG!" },
        { requestId: "req_contract_ping", sequence: 2, type: "completed" },
        { requestId: "req_contract_ping", sequence: 3, type: "checkpoint" },
      ]);

      await connection.close();
    });

    it("carries a capability grant to the handler byte-for-byte", async () => {
      // A grant lives inside the signed envelope, so any transport that
      // reorders, drops, or re-encodes a field breaks every signature on the
      // wire. Asserting the handler sees the exact grant is how an adapter
      // proves it did not.
      const grant = await buildGrant();
      let seen: SignedGrant | undefined;
      const handler: IncomingExecuteHandler = async function* (envelope) {
        seen = envelope.grant;
        yield { requestId: envelope.requestId, sequence: 0, type: "completed" };
      };

      const { listener, dialer } = await pair();
      const { baseUrl } = await listener.listen(handler);
      const connection = await dialer.dial(baseUrl);

      await collect(
        connection.execute(await buildEnvelope("PING!", "contract_grant", grant)),
      );

      expect(seen).toEqual(grant);
      await connection.close();
    });

    it("forwards resumeFromSequence so earlier events are skipped", async () => {
      const seen: Array<number | undefined> = [];
      const handler: IncomingExecuteHandler = async function* (envelope, options) {
        seen.push(options?.resumeFromSequence);
        const all: ExecutionEvent[] = [
          { requestId: envelope.requestId, sequence: 0, type: "accepted" },
          { requestId: envelope.requestId, sequence: 1, type: "token", text: "PONG!" },
          { requestId: envelope.requestId, sequence: 2, type: "completed" },
        ];
        for (const event of all) {
          const from = options?.resumeFromSequence;
          if (from === undefined || event.sequence > from) {
            yield event;
          }
        }
      };

      const { listener, dialer } = await pair();
      const { baseUrl } = await listener.listen(handler);
      const connection = await dialer.dial(baseUrl);

      const events = await collect(
        connection.execute(await buildEnvelope("PING!", "contract_resume"), {
          resumeFromSequence: 0,
        }),
      );

      expect(seen).toEqual([0]);
      expect(events).toEqual([
        { requestId: "req_contract_resume", sequence: 1, type: "token", text: "PONG!" },
        { requestId: "req_contract_resume", sequence: 2, type: "completed" },
      ]);

      await connection.close();
    });

    it("aborts the handler signal when the caller stops mid-stream", async () => {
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

      const { listener, dialer } = await pair();
      const { baseUrl } = await listener.listen(handler);
      const connection = await dialer.dial(baseUrl);

      const controller = new AbortController();
      const events = connection.execute(await buildEnvelope("PING!", "contract_cancel"), {
        signal: controller.signal,
      });
      const iterator = events[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toMatchObject({
        value: { sequence: 0, type: "accepted" },
      });

      controller.abort();
      await iterator.return?.(undefined);

      await expect.poll(() => aborted).toBe(true);
      await connection.close();
    });

    it("aborts the handler when the caller stops reading without a signal", async () => {
      // A client that just hangs up passes no AbortSignal — the disconnect is
      // the only notice the handler gets. Every transport must turn it into an
      // abort, or a handler blocked on its executor leaks for the process's
      // lifetime.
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

      const { listener, dialer } = await pair();
      const { baseUrl } = await listener.listen(handler);
      const connection = await dialer.dial(baseUrl);

      const events = connection.execute(
        await buildEnvelope("PING!", "contract_hangup"),
      );
      const iterator = events[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toMatchObject({
        value: { sequence: 0, type: "accepted" },
      });

      await iterator.return?.(undefined);
      await connection.close();

      await expect.poll(() => aborted).toBe(true);
    });

    it("serves two sequential executes over one dialled connection", async () => {
      const { listener, dialer } = await pair();
      const { baseUrl } = await listener.listen(await makeNodeHandler());
      const connection = await dialer.dial(baseUrl);

      const first = await collect(
        connection.execute(await buildEnvelope("PING!", "contract_seq_a")),
      );
      const second = await collect(
        connection.execute(await buildEnvelope("PING!", "contract_seq_b")),
      );

      expect(first.map((event) => event.type)).toEqual(
        second.map((event) => event.type),
      );
      expect(second).toContainEqual(
        expect.objectContaining({ type: "token", text: "PONG!" }),
      );

      await connection.close();
    });
  });
}

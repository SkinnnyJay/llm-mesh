/**
 * Admission is the boundary hostile input reaches first, and CLAUDE.md's
 * pyramid has named a property/fuzz tier since M1 without one existing. These
 * are the properties the rest of the node is entitled to assume.
 */
import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type SignableEnvelope,
} from "@mesh/protocol";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  admitEnvelope,
  createInProcessNode,
  createMemoryReplayMemory,
  signCheckpoint,
} from "../src/index.js";
import { createMemorySessionStore } from "@mesh/sessions";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);
const NOW = 1_000_000;

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function admit(envelope: unknown) {
  return admitEnvelope(envelope as Envelope, {
    identity: await createIdentityFromSeed(NODE_SEED),
    replayMemory: createMemoryReplayMemory(),
    clock: () => NOW,
  });
}

async function validEnvelope(
  sender: IdentityProvider,
  prompt = "PING!",
): Promise<Envelope> {
  const policy = { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: "msg_prop",
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: NOW,
    expiresAtMs: NOW + 60_000,
    nonce: "nonce_prop",
    sessionId: asSessionId("session_prop"),
    requestId: asRequestId("request_prop"),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

/** Every code admission is allowed to answer with. */
const PUBLIC_CODES = new Set<string>(Object.values(MeshErrorCode));

describe("admission properties", () => {
  it("never throws, whatever it is handed", async () => {
    // Total by contract: a transport calls this on unauthenticated input, and
    // an escaping exception is a crashed handler or a leaked stack trace
    // rather than a refusal.
    await fc.assert(
      fc.asyncProperty(fc.anything(), async (input) => {
        const result = await admit(input);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(PUBLIC_CODES.has(result.error.code)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("never admits an envelope with a field changed after signing", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const signed = await validEnvelope(client);
    const mutable = Object.keys(signed).filter((key) => key !== "signature");

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...mutable),
        fc.oneof(fc.string(), fc.integer(), fc.constant(null)),
        async (field, value) => {
          const tampered = { ...signed, [field]: value };
          // Changing a field either breaks the schema or breaks the signature;
          // which one is not the point, being refused is.
          const result = await admit(tampered);
          expect(result.ok).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("refuses every envelope missing any required field", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const signed = await validEnvelope(client);

    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...Object.keys(signed)), async (field) => {
        const { [field]: _dropped, ...without } = signed as Record<string, unknown>;
        const result = await admit(without);
        expect(result.ok).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it("refuses an extra field rather than ignoring it", async () => {
    // Strictness is what stops a sender smuggling meaning past the signature.
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const signed = await validEnvelope(client);

    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1 }).filter((key) => !(key in signed)),
        async (key) => {
          const result = await admit({ ...signed, [key]: "smuggled" });
          expect(result.ok).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("admits a prompt of any shape once it is signed", async () => {
    // The other direction: strictness must not make ordinary text unsendable.
    const client = await createIdentityFromSeed(CLIENT_SEED);

    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 512 }),
        async (prompt) => {
          const result = await admit(await validEnvelope(client, prompt));
          expect(result.ok).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("rehydrate properties", () => {
  async function node() {
    return createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: {
        // eslint-disable-next-line require-yield
        async *execute() {
          throw new Error("not used");
        },
      },
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => NOW,
    });
  }

  it("never throws on arbitrary input", async () => {
    // This route is reachable without authentication by design, so it is the
    // one place in the node where "whatever arrives" is the literal contract.
    const target = await node();

    await fc.assert(
      fc.asyncProperty(fc.anything(), async (input) => {
        const result = await target.rehydrateCheckpoint(input as never);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(PUBLIC_CODES.has(result.error.code)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("never throws on an arbitrary push proof", async () => {
    const target = await node();
    const issuer = await createIdentityFromSeed(CLIENT_SEED);
    const checkpoint = await signCheckpoint(issuer, {
      protocol: "mesh/1",
      sessionId: "session_fuzz",
      version: 1,
      policyDigest: await computePolicyDigest({ localOnly: false }),
      updatedAtMs: NOW,
      issuerNodeId: await issuer.getNodeId(),
      issuerPublicKey: hex(await issuer.getPublicKey()),
      recentMessages: [{ role: "assistant", text: "hi" }],
      consumedMessages: [],
    });

    await fc.assert(
      fc.asyncProperty(fc.anything(), async (proof) => {
        const result = await target.rehydrateCheckpoint(checkpoint, proof as never);
        // A garbage proof must be refused, never honoured and never fatal.
        expect(typeof result.ok).toBe("boolean");
      }),
      { numRuns: 200 },
    );
  });
});

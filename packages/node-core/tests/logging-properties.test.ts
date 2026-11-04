/**
 * Invariant 9 says observability is content-free by default. The existing
 * cases prove it for one fixed secret; these prove it for text nobody chose,
 * which is what catches a path that leaks only certain shapes — a long prompt,
 * one that survives truncation, one that lands in a field somebody added later.
 */
import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import { createMemoryLogger, MESH_LOG_FIELD_NAMES } from "@mesh/logging";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "../src/index.js";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);
const NOW = 1_000_000;

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** Echoes the prompt, so one marker covers both the request and the answer. */
const echo: Executor = {
  async *execute(request) {
    yield { requestId: request.requestId, sequence: 0, type: "accepted" };
    yield { requestId: request.requestId, sequence: 1, type: "token", text: request.prompt };
    yield { requestId: request.requestId, sequence: 2, type: "completed" };
  },
};

async function signedEnvelope(
  sender: IdentityProvider,
  prompt: string,
  overrides: Partial<SignableEnvelope> = {},
): Promise<Envelope> {
  const policy = { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: "msg_log",
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: NOW,
    expiresAtMs: NOW + 60_000,
    nonce: "nonce_log",
    sessionId: asSessionId("session_log"),
    requestId: asRequestId("request_log"),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
    ...overrides,
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

/** A marker no logged field could contain by coincidence. */
const marker = fc.stringMatching(/^[0-9a-f]{24}$/).map((s) => `SECRET-${s}`);

describe("logging is content-free for text nobody chose", () => {
  it("never writes the prompt or the answer, for any marker", async () => {
    await fc.assert(
      fc.asyncProperty(marker, async (secret) => {
        const { logger, entries } = createMemoryLogger();
        const node = createInProcessNode({
          identity: await createIdentityFromSeed(NODE_SEED),
          executor: echo,
          replayMemory: createMemoryReplayMemory(),
          sessionStore: createMemorySessionStore(),
          clock: () => NOW,
          logger,
        });
        const client = await createIdentityFromSeed(CLIENT_SEED);

        for await (const _event of node.handle(
          await signedEnvelope(client, `tell me about ${secret}`),
        )) {
          // drain: the whole turn, including the checkpoint it writes
        }

        expect(JSON.stringify(entries)).not.toContain(secret);
      }),
      { numRuns: 60 },
    );
  });

  it("never writes it on the paths that refuse the work either", async () => {
    // Denials log more than admissions do, and an error message is the easiest
    // place for content to end up by accident.
    await fc.assert(
      fc.asyncProperty(marker, async (secret) => {
        const { logger, entries } = createMemoryLogger();
        const node = createInProcessNode({
          identity: await createIdentityFromSeed(NODE_SEED),
          executor: echo,
          replayMemory: createMemoryReplayMemory(),
          sessionStore: createMemorySessionStore(),
          clock: () => NOW,
          logger,
        });
        const client = await createIdentityFromSeed(CLIENT_SEED);
        const prompt = `tell me about ${secret}`;

        // expired, then replayed, then tampered: three different refusals
        for await (const _e of node.handle(
          await signedEnvelope(client, prompt, { expiresAtMs: NOW - 1 }),
        )) {
          // drain
        }
        const good = await signedEnvelope(client, prompt);
        for await (const _e of node.handle(good)) {
          // drain
        }
        for await (const _e of node.handle(good)) {
          // drain: same message id, refused as replay
        }
        for await (const _e of node.handle({ ...good, signature: "0".repeat(128) })) {
          // drain: signature no longer verifies
        }

        expect(JSON.stringify(entries)).not.toContain(secret);
      }),
      { numRuns: 40 },
    );
  });

  it("survives any field name, including ones that shadow Object.prototype", async () => {
    // Found by this property: a field called `valueOf` made pino throw while
    // serialising, and `__proto__` would have reparented the record instead of
    // adding a field. Logging runs on the admission path, so it has to be
    // total for whatever key a caller picks.
    await fc.assert(
      fc.property(
        // A listed field carries its primitive value by design (`to`, `from`,
        // `message`), so the property is about every name nobody listed.
        // Without this filter a short random key like "to" fails it.
        fc
          .string({ minLength: 1, maxLength: 24 })
          .filter((k) => !k.includes('"') && !MESH_LOG_FIELD_NAMES.includes(k)),
        marker,
        (key, secret) => {
          const { logger, entries } = createMemoryLogger();
          logger.info({ event: "request.admitted", [key]: secret } as never);

          const serialised = JSON.stringify(entries);
          expect(serialised).not.toContain(secret);
        },
      ),
      { numRuns: 100 },
    );
  });
});

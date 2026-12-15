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
        }

        expect(JSON.stringify(entries)).not.toContain(secret);
      }),
      { numRuns: 60 },
    );
  });

  it("never writes it on the paths that refuse the work either", async () => {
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

        for await (const _e of node.handle(
          await signedEnvelope(client, prompt, { expiresAtMs: NOW - 1 }),
        )) {
        }
        const good = await signedEnvelope(client, prompt);
        for await (const _e of node.handle(good)) {
        }
        for await (const _e of node.handle(good)) {
        }
        for await (const _e of node.handle({ ...good, signature: "0".repeat(128) })) {
        }

        expect(JSON.stringify(entries)).not.toContain(secret);
      }),
      { numRuns: 40 },
    );
  });

  it("survives any field name, including ones that shadow Object.prototype", async () => {
    await fc.assert(
      fc.property(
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

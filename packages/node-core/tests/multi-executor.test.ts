import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  canonicalGrantBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type SignableEnvelope,
  type SignableGrant,
  type SignedGrant,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "../src/index.js";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);
const ROOT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 151);
const NOW = 1_000_000;

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function namedExecutor(name: string): Executor {
  return {
    async *execute(request) {
      yield { requestId: request.requestId, sequence: 0, type: "accepted" };
      yield { requestId: request.requestId, sequence: 1, type: "token", text: name };
      yield { requestId: request.requestId, sequence: 2, type: "completed" };
    },
  };
}

async function signEnvelope(
  sender: IdentityProvider,
  options: { executor?: string; messageId: string; grant?: SignedGrant },
): Promise<Envelope> {
  const policy = { localOnly: false };
  const payload =
    options.executor === undefined
      ? { prompt: "hello", policy }
      : { prompt: "hello", policy, executor: options.executor };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: options.messageId,
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: NOW,
    expiresAtMs: NOW + 60_000,
    nonce: `nonce_${options.messageId}`,
    sessionId: asSessionId(`session_${options.messageId}`),
    requestId: asRequestId(`req_${options.messageId}`),
    policyDigest: await computePolicyDigest(policy),
    ...(options.grant === undefined ? {} : { grant: options.grant }),
    payload,
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

async function collect(source: AsyncIterable<ExecutionEvent>) {
  const events: ExecutionEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

function answer(events: ExecutionEvent[]): string {
  return events.flatMap((e) => (e.type === "token" ? [e.text] : [])).join("");
}

function denial(events: ExecutionEvent[]): string | undefined {
  const last = events.at(-1);
  return last?.type === "failed" ? last.error.code : undefined;
}

async function nodeWith(options: {
  executors: { kind: string; executor: Executor; toolExecuting?: boolean }[];
  trustedGrantRoots?: string[];
  allowCliAgentPublic?: boolean;
}) {
  return createInProcessNode({
    identity: await createIdentityFromSeed(NODE_SEED),
    executors: options.executors,
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: () => NOW,
    ...(options.trustedGrantRoots === undefined
      ? {}
      : { trustedGrantRoots: options.trustedGrantRoots }),
    ...(options.allowCliAgentPublic === true ? { allowCliAgentPublic: true } : {}),
  });
}

describe("a node running several executors", () => {
  const pair = () => [
    { kind: "fake", executor: namedExecutor("from-fake") },
    { kind: "ollama", executor: namedExecutor("from-ollama") },
  ];

  it("uses the first non-tool-executing kind when a request names none", async () => {
    const node = await nodeWith({ executors: pair() });
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const events = await collect(node.handle(await signEnvelope(client, { messageId: "m1" })));

    expect(answer(events)).toBe("from-fake");
  });

  it("runs the kind a request names", async () => {
    const node = await nodeWith({ executors: pair() });
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const events = await collect(
      node.handle(await signEnvelope(client, { messageId: "m2", executor: "ollama" })),
    );

    expect(answer(events)).toBe("from-ollama");
  });

  it("refuses a kind it does not run rather than substituting", async () => {
    const node = await nodeWith({ executors: pair() });
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const events = await collect(
      node.handle(await signEnvelope(client, { messageId: "m3", executor: "cli-agent" })),
    );

    expect(denial(events)).toBe(MeshErrorCode.PolicyDeny);
    expect(answer(events)).toBe("");
  });

  it("never makes a tool-executing executor the default", async () => {
    const node = await nodeWith({
      executors: [
        { kind: "cli-agent", executor: namedExecutor("from-agent"), toolExecuting: true },
        { kind: "fake", executor: namedExecutor("from-fake") },
      ],
    });
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const events = await collect(node.handle(await signEnvelope(client, { messageId: "m4" })));

    expect(answer(events)).toBe("from-fake");
  });

  it("still lets a node offer only a tool-executing executor", async () => {
    const node = await nodeWith({
      executors: [
        { kind: "cli-agent", executor: namedExecutor("from-agent"), toolExecuting: true },
      ],
      allowCliAgentPublic: true,
    });
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const events = await collect(node.handle(await signEnvelope(client, { messageId: "m5" })));

    expect(answer(events)).toBe("from-agent");
  });

  it("refuses to construct a node whose executors are all tool-executing", async () => {
    await expect(
      (async () =>
        nodeWith({
          executors: [
            { kind: "cli-agent", executor: namedExecutor("a"), toolExecuting: true },
            { kind: "other-agent", executor: namedExecutor("b"), toolExecuting: true },
          ],
        }))(),
    ).rejects.toThrow(/default/);
  });
});

describe("grants scope the requested executor", () => {
  async function grantFor(subject: IdentityProvider, executors: string[]): Promise<SignedGrant> {
    const root = await createIdentityFromSeed(ROOT_SEED);
    const signable: SignableGrant = {
      protocol: "mesh/1",
      type: "grant",
      subjectPublicKey: hex(await subject.getPublicKey()),
      scopes: { executors, checkpointPush: false },
      issuerPublicKey: hex(await root.getPublicKey()),
      issuedAtMs: NOW - 1_000,
      expiresAtMs: NOW + 600_000,
    };
    return { ...signable, signature: hex(await root.sign(canonicalGrantBytes(signable))) };
  }

  async function gatedNode() {
    const root = await createIdentityFromSeed(ROOT_SEED);
    return nodeWith({
      executors: [
        { kind: "fake", executor: namedExecutor("from-fake") },
        { kind: "ollama", executor: namedExecutor("from-ollama") },
      ],
      trustedGrantRoots: [hex(await root.getPublicKey())],
    });
  }

  it("denies a kind the grant does not name, on a node that runs it", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const node = await gatedNode();

    const events = await collect(
      node.handle(
        await signEnvelope(client, {
          messageId: "g1",
          executor: "ollama",
          grant: await grantFor(client, ["fake"]),
        }),
      ),
    );

    expect(denial(events)).toBe(MeshErrorCode.PolicyDeny);
  });

  it("admits a kind the grant names", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const node = await gatedNode();

    const events = await collect(
      node.handle(
        await signEnvelope(client, {
          messageId: "g2",
          executor: "ollama",
          grant: await grantFor(client, ["ollama"]),
        }),
      ),
    );

    expect(answer(events)).toBe("from-ollama");
  });

  it("scopes the default too, not just a named kind", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const node = await gatedNode();

    const events = await collect(
      node.handle(
        await signEnvelope(client, { messageId: "g3", grant: await grantFor(client, ["ollama"]) }),
      ),
    );

    expect(denial(events)).toBe(MeshErrorCode.PolicyDeny);
  });
});

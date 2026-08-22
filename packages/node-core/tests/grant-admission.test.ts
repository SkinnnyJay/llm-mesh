import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  canonicalGrantBytes,
  computePolicyDigest,
  MAX_GRANT_TTL_MS,
  type Envelope,
  type SignableEnvelope,
  type ExecutionEvent,
  type SignableGrant,
  type SignedGrant,
} from "@mesh/protocol";
import { createMemoryLogger } from "@mesh/logging";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import {
  admitEnvelope,
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "../src/index.js";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const ROOT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 51);
const OTHER_ROOT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 71);
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);
const OTHER_CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 151);

const NOW = 1_000_000;

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function issueGrant(
  subject: IdentityProvider,
  options: {
    root?: IdentityProvider;
    executors?: string[];
    issuedAtMs?: number;
    expiresAtMs?: number;
  } = {},
): Promise<SignedGrant> {
  const root = options.root ?? (await createIdentityFromSeed(ROOT_SEED));
  const signable: SignableGrant = {
    protocol: "mesh/1",
    type: "grant",
    subjectPublicKey: hex(await subject.getPublicKey()),
    scopes: {
      executors: options.executors ?? ["fake"],
      checkpointPush: false,
    },
    issuerPublicKey: hex(await root.getPublicKey()),
    issuedAtMs: options.issuedAtMs ?? NOW - 1_000,
    expiresAtMs: options.expiresAtMs ?? NOW + 600_000,
  };
  return { ...signable, signature: hex(await root.sign(canonicalGrantBytes(signable))) };
}

async function signEnvelope(
  sender: IdentityProvider,
  grant?: SignedGrant,
  messageId = "msg_1",
): Promise<Envelope> {
  const policy = { localOnly: false };
  const signable: SignableEnvelope = {
    protocol: "mesh/1",
    messageId,
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: NOW,
    expiresAtMs: NOW + 60_000,
    nonce: `nonce_${messageId}`,
    sessionId: asSessionId("session_1"),
    requestId: asRequestId("request_1"),
    policyDigest: await computePolicyDigest(policy),
    ...(grant === undefined ? {} : { grant }),
    payload: { prompt: "PING!", policy },
  };
  return { ...signable, signature: hex(await sender.sign(canonicalBytes(signable))) };
}

async function admit(
  envelope: Envelope,
  authorization?: {
    trustedGrantRoots?: readonly string[];
    deniedSenders?: readonly string[];
  },
) {
  return admitEnvelope(envelope, {
    identity: await createIdentityFromSeed(NODE_SEED),
    replayMemory: createMemoryReplayMemory(),
    clock: () => NOW,
    ...(authorization ?? {}),
  });
}

async function trustedRoots(): Promise<string[]> {
  return [hex(await (await createIdentityFromSeed(ROOT_SEED)).getPublicKey())];
}

async function collectEvents(
  source: AsyncIterable<ExecutionEvent>,
): Promise<ExecutionEvent[]> {
  const events: ExecutionEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

describe("grant admission", () => {
  it("ignores grants entirely when no roots are configured", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);

    // The default must stay byte-identical to a node that has never heard of
    // grants, or turning the feature on becomes a silent behaviour change.
    const result = await admit(await signEnvelope(client));

    expect(result.ok).toBe(true);
  });

  it("denies a sender that presents no grant once roots are configured", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const result = await admit(await signEnvelope(client), {
      trustedGrantRoots: await trustedRoots(),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("admits a sender carrying a grant from a trusted root", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const envelope = await signEnvelope(client, await issueGrant(client));

    const result = await admit(envelope, {
      trustedGrantRoots: await trustedRoots(),
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.grant?.scopes.executors).toEqual(["fake"]);
  });

  it("refuses a grant stolen from another principal's envelope", async () => {
    // The property that makes a grant safe to put on the wire: it names the
    // key that must sign the envelope carrying it.
    const victim = await createIdentityFromSeed(CLIENT_SEED);
    const thief = await createIdentityFromSeed(OTHER_CLIENT_SEED);
    const stolen = await issueGrant(victim);

    const result = await admit(await signEnvelope(thief, stolen), {
      trustedGrantRoots: await trustedRoots(),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("refuses an envelope whose grant was stripped after signing", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const signed = await signEnvelope(client, await issueGrant(client));
    const { grant: _removed, ...stripped } = signed;

    // The envelope signature covers the grant, so removing it must break the
    // envelope, not merely lose a field.
    const result = await admit(stripped as Envelope, {
      trustedGrantRoots: await trustedRoots(),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(MeshErrorCode.InvalidSignature);
    }
  });

  it("refuses a grant signed by an untrusted root", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const rogue = await createIdentityFromSeed(OTHER_ROOT_SEED);
    const envelope = await signEnvelope(client, await issueGrant(client, { root: rogue }));

    const result = await admit(envelope, {
      trustedGrantRoots: await trustedRoots(),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("reports an expired grant as EXPIRED so the fix is obvious", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const envelope = await signEnvelope(
      client,
      await issueGrant(client, { issuedAtMs: NOW - 10_000, expiresAtMs: NOW - 1 }),
    );

    const result = await admit(envelope, {
      trustedGrantRoots: await trustedRoots(),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.Expired);
  });

  it("refuses a grant whose lifetime exceeds the verifier's maximum", async () => {
    // Expiry is the only fleet-wide revocation, so the verifier must not take
    // the issuer's word for how long that is.
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const envelope = await signEnvelope(
      client,
      await issueGrant(client, {
        issuedAtMs: NOW - 1_000,
        expiresAtMs: NOW - 1_000 + MAX_GRANT_TTL_MS + 1,
      }),
    );

    const result = await admit(envelope, {
      trustedGrantRoots: await trustedRoots(),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("refuses a grant issued beyond the clock-skew window", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const envelope = await signEnvelope(
      client,
      await issueGrant(client, {
        issuedAtMs: NOW + 3_600_000,
        expiresAtMs: NOW + 7_200_000,
      }),
    );

    const result = await admit(envelope, {
      trustedGrantRoots: await trustedRoots(),
    });

    expect(result.ok).toBe(false);
    // Not EXPIRED: a not-yet-valid grant is a clock problem, and calling it
    // expiry sends an operator to renew a grant that is already fresh.
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("exempts the node's own envelopes from needing a grant", async () => {
    // sender === localNodeId is a same-key proof, strictly stronger than a
    // delegated credential. Without this, enabling grants denies the operator's
    // own CLI and every demo script.
    const node = await createIdentityFromSeed(NODE_SEED);

    const result = await admit(await signEnvelope(node), {
      trustedGrantRoots: await trustedRoots(),
    });

    expect(result.ok).toBe(true);
  });

  it("lets a local deny beat a valid grant", async () => {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const envelope = await signEnvelope(client, await issueGrant(client));

    const result = await admit(envelope, {
      trustedGrantRoots: await trustedRoots(),
      deniedSenders: [await client.getNodeId()],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("applies a local deny even with no roots configured", async () => {
    // Invariant 3: an operator's deny is not contingent on a feature flag.
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const result = await admit(await signEnvelope(client), {
      deniedSenders: [await client.getNodeId()],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.PolicyDeny);
  });

  it("denies the local node when the operator denies it explicitly", async () => {
    const node = await createIdentityFromSeed(NODE_SEED);

    const result = await admit(await signEnvelope(node), {
      trustedGrantRoots: await trustedRoots(),
      deniedSenders: [await node.getNodeId()],
    });

    expect(result.ok).toBe(false);
  });
});

describe("grant scope gate", () => {
  async function collect(source: AsyncIterable<ExecutionEvent>) {
    const events: ExecutionEvent[] = [];
    for await (const event of source) events.push(event);
    return events;
  }

  const echo: Executor = {
    async *execute(request) {
      yield { requestId: request.requestId, sequence: 0, type: "accepted" };
      yield { requestId: request.requestId, sequence: 1, type: "completed" };
    },
  };

  async function nodeWith(options: {
    executorKind: string;
    toolExecuting?: boolean;
  }) {
    return createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: echo,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => NOW,
      trustedGrantRoots: await trustedRoots(),
      executorKind: options.executorKind,
      ...(options.toolExecuting === true ? { toolExecutingExecutor: true } : {}),
    });
  }

  async function run(
    node: ReturnType<typeof createInProcessNode>,
    executors: string[],
    executorKind: string,
  ) {
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const grant = await issueGrant(client, { executors });
    return collect(node.handle(await signEnvelope(client, grant, `msg_${executorKind}_${executors.join("-")}`)));
  }

  it("admits an executor the grant names", async () => {
    const events = await run(await nodeWith({ executorKind: "fake" }), ["fake"], "fake");

    expect(events.some((event) => event.type === "failed")).toBe(false);
    expect(events.map((event) => event.type)).toContain("completed");
  });

  it("denies an executor the grant does not name", async () => {
    const events = await run(await nodeWith({ executorKind: "ollama" }), ["fake"], "ollama");

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.PolicyDeny },
    });
  });

  it("lets a wildcard reach a plain executor", async () => {
    const events = await run(await nodeWith({ executorKind: "ollama" }), ["*"], "ollama");

    expect(events.some((event) => event.type === "failed")).toBe(false);
    expect(events.map((event) => event.type)).toContain("completed");
  });

  it("never lets a wildcard reach a tool-executing executor", async () => {
    // The rule that lets an operator add a shell-capable executor without
    // every wildcard grant already in the fleet silently gaining shell access.
    const node = await nodeWith({ executorKind: "cli-agent", toolExecuting: true });

    const events = await run(node, ["*"], "cli-agent");

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.PolicyDeny },
    });
  });

  it("admits a remote sender to a tool-executing executor named literally", async () => {
    // This is what replaces --allow-cli-agent-public's all-or-nothing hatch:
    // a named scope, for one principal, instead of opening the door to every
    // sender at once.
    const node = await nodeWith({ executorKind: "cli-agent", toolExecuting: true });

    const events = await run(node, ["cli-agent"], "cli-agent");

    expect(events.some((event) => event.type === "failed")).toBe(false);
    expect(events.map((event) => event.type)).toContain("completed");
  });

  it("refuses to construct a node with roots but no executor kind", async () => {
    await expect(
      (async () =>
        createInProcessNode({
          identity: await createIdentityFromSeed(NODE_SEED),
          executor: echo,
          replayMemory: createMemoryReplayMemory(),
          sessionStore: createMemorySessionStore(),
          trustedGrantRoots: await trustedRoots(),
        }))(),
    ).rejects.toThrow(/executorKind/);
  });
});

describe("grant expiry warning", () => {
  const echo: Executor = {
    async *execute(request) {
      yield { requestId: request.requestId, sequence: 0, type: "accepted" };
      yield { requestId: request.requestId, sequence: 1, type: "completed" };
    },
  };

  async function runWith(grant: SignedGrant, messageId: string) {
    const { logger, entries } = createMemoryLogger();
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: echo,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => NOW,
      trustedGrantRoots: await trustedRoots(),
      executorKind: "fake",
      logger,
    });
    const client = await createIdentityFromSeed(CLIENT_SEED);
    for await (const _event of node.handle(await signEnvelope(client, grant, messageId))) {
      // drain
    }
    return entries.filter((entry) => entry.event === "grant.expiring");
  }

  it("warns while a grant is in its final fifth, when reissuing still helps", async () => {
    const expiring = await issueGrant(await createIdentityFromSeed(CLIENT_SEED), {
      issuedAtMs: NOW - 900,
      expiresAtMs: NOW + 100,
    });

    expect(await runWith(expiring, "msg_expiring")).toHaveLength(1);
  });

  it("stays quiet for a grant with most of its life left", async () => {
    const fresh = await issueGrant(await createIdentityFromSeed(CLIENT_SEED), {
      issuedAtMs: NOW - 100,
      expiresAtMs: NOW + 900,
    });

    expect(await runWith(fresh, "msg_fresh")).toHaveLength(0);
  });
});

describe("resume does not bypass the scope gate", () => {
  it("refuses to re-serve cached output to a grant that no longer admits the executor", async () => {
    // Cached history only exists where this node executed, so the scope that
    // governed producing the output must govern re-serving it. Otherwise a
    // narrower grant — or anyone who learned the requestId — could pull output
    // past the check that denies them the executor.
    const echo: Executor = {
      async *execute(request) {
        yield { requestId: request.requestId, sequence: 0, type: "accepted" };
        yield { requestId: request.requestId, sequence: 1, type: "token", text: "PONG!" };
        yield { requestId: request.requestId, sequence: 2, type: "completed" };
      },
    };
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: echo,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => NOW,
      trustedGrantRoots: await trustedRoots(),
      executorKind: "fake",
    });
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const admitted = await collectEvents(
      node.handle(
        await signEnvelope(client, await issueGrant(client, { executors: ["fake"] }), "m1"),
      ),
    );
    expect(admitted.some((event) => event.type === "failed")).toBe(false);

    // Same requestId, so the cache is hit — but this grant names a different
    // executor than the one that produced it.
    const narrowed = await issueGrant(client, { executors: ["ollama"] });
    const resumed = await collectEvents(
      node.handle(await signEnvelope(client, narrowed, "m1"), { resumeFromSequence: 0 }),
    );

    expect(resumed.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.PolicyDeny },
    });
    expect(resumed.some((event) => event.type === "token")).toBe(false);
  });
});

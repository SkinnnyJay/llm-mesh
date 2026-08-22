import { MeshErrorCode, err, ok } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import { signCheckpoint } from "@mesh/node-core";
import { MESH_PROTOCOL, type SessionCheckpoint } from "@mesh/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  createHttpPeerTransport,
  fetchCheckpointHttp,
  type HttpPeerTransportOptions,
} from "../src/index.js";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);

const openTransports: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (openTransports.length > 0) {
    await openTransports.pop()!.close();
  }
});

async function listen(options: HttpPeerTransportOptions): Promise<string> {
  const transport = createHttpPeerTransport(options);
  openTransports.push(transport);
  const { baseUrl } = await transport.listen(async function* () {});
  return baseUrl;
}

async function buildCheckpoint(
  sessionId = "session_c1",
): Promise<SessionCheckpoint> {
  const identity = await createIdentityFromSeed(NODE_SEED);
  return signCheckpoint(identity, {
    protocol: MESH_PROTOCOL,
    sessionId,
    version: 1,
    policyDigest: "digest_c1",
    recentMessages: [
      { role: "user", text: "PING!" },
      { role: "assistant", text: "PONG!" },
    ],
    consumedMessages: [
      { sender: "node_client", messageId: "msg_c1", expiresAtMs: 61_000 },
    ],
    updatedAtMs: 1_000,
    issuerNodeId: await identity.getNodeId(),
    issuerPublicKey: Buffer.from(await identity.getPublicKey()).toString("hex"),
  });
}

describe("GET /v1/sessions/:sessionId/checkpoint", () => {
  it("returns the signed checkpoint the node exported", async () => {
    const checkpoint = await buildCheckpoint();
    const baseUrl = await listen({
      // About the route, not the door: an absent policy now shuts it.
      checkpointExport: { mode: "open" },
      exportCheckpoint: (sessionId) =>
        sessionId === checkpoint.sessionId ? checkpoint : null,
    });

    const response = await fetch(`${baseUrl}/v1/sessions/session_c1/checkpoint`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(checkpoint);
  });

  it("returns 404 when the node has no checkpoint for the session", async () => {
    const baseUrl = await listen({
      checkpointExport: { mode: "open" },
      exportCheckpoint: () => null,
    });

    const response = await fetch(`${baseUrl}/v1/sessions/session_missing/checkpoint`);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: MeshErrorCode.NotFound },
    });
  });

  it("returns 404 when no exportCheckpoint hook is configured", async () => {
    const baseUrl = await listen({});

    const response = await fetch(`${baseUrl}/v1/sessions/session_c1/checkpoint`);

    expect(response.status).toBe(404);
    await response.body?.cancel();
  });
});

// A checkpoint is the transcript. On a node anyone can reach, the export route
// must not answer a bare GET.
describe("GET /v1/sessions/:sessionId/checkpoint under a token policy", () => {
  async function listenGuarded(
    checkpointExport: HttpPeerTransportOptions["checkpointExport"],
    checkpoint: SessionCheckpoint,
  ): Promise<string> {
    return listen({
      ...(checkpointExport === undefined ? {} : { checkpointExport }),
      exportCheckpoint: (sessionId) =>
        sessionId === checkpoint.sessionId ? checkpoint : null,
    });
  }

  it("serves the checkpoint to the matching bearer token", async () => {
    const checkpoint = await buildCheckpoint();
    const baseUrl = await listenGuarded({ mode: "token", token: "s3cret" }, checkpoint);

    const response = await fetch(`${baseUrl}/v1/sessions/session_c1/checkpoint`, {
      headers: { authorization: "Bearer s3cret" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(checkpoint);
  });

  it("answers 401 for a wrong or missing token, without touching the node", async () => {
    const checkpoint = await buildCheckpoint();
    let exported = 0;
    const baseUrl = await listen({
      checkpointExport: { mode: "token", token: "s3cret" },
      exportCheckpoint: () => {
        exported += 1;
        return checkpoint;
      },
    });

    const wrong = await fetch(`${baseUrl}/v1/sessions/session_c1/checkpoint`, {
      headers: { authorization: "Bearer guess" },
    });
    expect(wrong.status).toBe(401);
    await expect(wrong.json()).resolves.toMatchObject({
      error: { code: MeshErrorCode.PolicyDeny },
    });

    const missing = await fetch(`${baseUrl}/v1/sessions/session_c1/checkpoint`);
    expect(missing.status).toBe(401);
    await missing.body?.cancel();

    expect(exported).toBe(0);
  });

  it("answers 403 when export is closed, whatever the caller presents", async () => {
    const checkpoint = await buildCheckpoint();
    const baseUrl = await listenGuarded({ mode: "closed" }, checkpoint);

    const response = await fetch(`${baseUrl}/v1/sessions/session_c1/checkpoint`, {
      headers: { authorization: "Bearer s3cret" },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: MeshErrorCode.PolicyDeny },
    });
  });

  it("shuts when no policy is configured", async () => {
    // A transport wired without a policy used to serve the transcript to
    // anyone who asked. Forwarding this field is a spread, so a refactor that
    // dropped it would have opened the route silently; now it closes it.
    const checkpoint = await buildCheckpoint();
    const baseUrl = await listenGuarded(undefined, checkpoint);

    const response = await fetch(`${baseUrl}/v1/sessions/session_c1/checkpoint`);

    expect(response.status).toBe(403);
  });

  it("fetchCheckpointHttp carries the token it is given", async () => {
    const checkpoint = await buildCheckpoint();
    const baseUrl = await listenGuarded({ mode: "token", token: "s3cret" }, checkpoint);

    await expect(
      fetchCheckpointHttp(baseUrl, "session_c1", { token: "s3cret" }),
    ).resolves.toEqual(checkpoint);
    await expect(fetchCheckpointHttp(baseUrl, "session_c1")).rejects.toThrow(
      /status 401/,
    );
  });
});

describe("POST /v1/sessions/rehydrate", () => {
  async function post(baseUrl: string, body: unknown): Promise<Response> {
    return fetch(`${baseUrl}/v1/sessions/rehydrate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("accepts a valid checkpoint and reports ok", async () => {
    const checkpoint = await buildCheckpoint();
    const received: SessionCheckpoint[] = [];
    const baseUrl = await listen({
      rehydrateCheckpoint: async (candidate) => {
        received.push(candidate);
        return ok(undefined);
      },
    });

    const response = await post(baseUrl, checkpoint);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(received).toEqual([checkpoint]);
  });

  it("rejects a malformed checkpoint with 400 and never calls the node", async () => {
    let called = false;
    const baseUrl = await listen({
      rehydrateCheckpoint: async () => {
        called = true;
        return ok(undefined);
      },
    });

    const response = await post(baseUrl, { protocol: MESH_PROTOCOL });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: MeshErrorCode.SchemaInvalid },
    });
    expect(called).toBe(false);
  });

  it("surfaces the node's rejection code with 400", async () => {
    const checkpoint = await buildCheckpoint();
    const baseUrl = await listen({
      rehydrateCheckpoint: async () =>
        err({ code: MeshErrorCode.PolicyDeny, message: "checkpoint policy digest mismatch" }),
    });

    const response = await post(baseUrl, checkpoint);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: MeshErrorCode.PolicyDeny,
        message: "checkpoint policy digest mismatch",
      },
    });
  });

  it("returns 404 when no rehydrateCheckpoint hook is configured", async () => {
    const baseUrl = await listen({});

    const response = await post(baseUrl, await buildCheckpoint());

    expect(response.status).toBe(404);
    await response.body?.cancel();
  });
});

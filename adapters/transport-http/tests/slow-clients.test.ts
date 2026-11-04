/**
 * A client that opens a connection and never finishes its request holds a
 * socket and a file descriptor for as long as the server lets it. Node's
 * defaults allow 60 seconds for headers and 5 minutes for the body, and check
 * those timers only every 30 seconds, so a few thousand stalled sockets exhaust
 * a node long before any of them is closed.
 */
import { connect, type Socket } from "node:net";
import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type IncomingExecuteHandler,
  type SignableEnvelope,
} from "@mesh/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpPeerTransport, type HttpPeerTransportOptions } from "../src/index.js";

const openTransports: Array<{ close(): Promise<void> }> = [];
const sockets: Socket[] = [];

afterEach(async () => {
  while (sockets.length > 0) sockets.pop()!.destroy();
  while (openTransports.length > 0) await openTransports.pop()!.close();
});

async function listen(
  options: HttpPeerTransportOptions = {},
  handler: IncomingExecuteHandler = async function* () {},
) {
  const transport = createHttpPeerTransport(options);
  openTransports.push(transport);
  const { baseUrl } = await transport.listen(handler);
  return { transport, baseUrl };
}

async function envelope(): Promise<Envelope> {
  const sender = await createIdentityFromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 9));
  const policy = { localOnly: false };
  const now = Date.now();
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: "msg_drain",
    sender: await sender.getNodeId(),
    senderPublicKey: Buffer.from(await sender.getPublicKey()).toString("hex"),
    payloadType: "chat",
    issuedAtMs: now,
    expiresAtMs: now + 60_000,
    nonce: "nonce_drain",
    sessionId: asSessionId("session_drain"),
    requestId: asRequestId("req_drain"),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: "hi", policy },
  };
  const signature = Buffer.from(await sender.sign(canonicalBytes(unsigned))).toString("hex");
  return { ...unsigned, signature };
}

/** Opens a socket that sends half a request and then goes quiet. */
async function stall(baseUrl: string, partial: string): Promise<Socket> {
  const { hostname, port } = new URL(baseUrl);
  const socket = await new Promise<Socket>((resolve, reject) => {
    const opened = connect(Number(port), hostname, () => resolve(opened));
    opened.on("error", reject);
  });
  sockets.push(socket);
  // Read whatever the server answers, or the socket stays paused and never
  // sees the server hang up.
  socket.resume();
  socket.write(partial);
  return socket;
}

const closed = (socket: Socket): Promise<number> => {
  const startedAt = Date.now();
  return new Promise((resolve) => socket.on("close", () => resolve(Date.now() - startedAt)));
};

describe("slow clients", () => {
  it("closes a connection whose headers never finish", { timeout: 10_000 }, async () => {
    const { baseUrl } = await listen({ requestTimeoutMs: 500 });
    const socket = await stall(baseUrl, "POST /v1/execute HTTP/1.1\r\nHost: x\r\n");

    expect(await closed(socket)).toBeLessThan(3_000);
  });

  it("closes a connection whose body never finishes", { timeout: 10_000 }, async () => {
    const { baseUrl } = await listen({ requestTimeoutMs: 500 });
    const socket = await stall(
      baseUrl,
      "POST /v1/execute HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{",
    );

    expect(await closed(socket)).toBeLessThan(3_000);
  });

  it("stops promptly while a connection is stalled", { timeout: 10_000 }, async () => {
    const { transport, baseUrl } = await listen();
    await stall(baseUrl, "POST /v1/execute HTTP/1.1\r\nHost: x\r\n");

    const startedAt = Date.now();
    await transport.close();
    openTransports.pop();

    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("refuses a request timeout that is not a positive integer", async () => {
    const transport = createHttpPeerTransport({ requestTimeoutMs: 0 });

    await expect(transport.listen(async function* () {})).rejects.toThrow(
      "requestTimeoutMs must be a positive integer",
    );
  });

  it("lets a running execution finish while it stops", { timeout: 10_000 }, async () => {
    // Closing the stalled sockets must not cut a stream that is mid-answer.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { transport, baseUrl } = await listen({}, async function* (incoming) {
      yield { requestId: incoming.requestId, sequence: 0, type: "accepted" };
      await gate;
      yield { requestId: incoming.requestId, sequence: 1, type: "completed" };
    });
    const client = createHttpPeerTransport();
    openTransports.push(client);
    const events: ExecutionEvent[] = [];
    const stream = (await client.dial(baseUrl)).execute(await envelope())[Symbol.asyncIterator]();
    events.push((await stream.next()).value as ExecutionEvent);
    await stall(baseUrl, "POST /v1/execute HTTP/1.1\r\nHost: x\r\n");

    const stopping = transport.close();
    // Late enough that shutdown has already dealt with the open sockets.
    setTimeout(release, 200);
    for (let next = await stream.next(); next.done !== true; next = await stream.next()) {
      events.push(next.value);
    }
    await stopping;
    openTransports.splice(openTransports.indexOf(transport), 1);

    expect(events.map((event) => event.type)).toEqual(["accepted", "completed"]);
  });
});

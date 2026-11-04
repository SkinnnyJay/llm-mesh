/**
 * A client that opens a connection and never finishes its request holds a
 * socket and a file descriptor for as long as the server lets it. Node's
 * defaults allow 60 seconds for headers and 5 minutes for the body, and check
 * those timers only every 30 seconds, so a few thousand stalled sockets exhaust
 * a node long before any of them is closed.
 */
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpPeerTransport, type HttpPeerTransportOptions } from "../src/index.js";

const openTransports: Array<{ close(): Promise<void> }> = [];
const sockets: Socket[] = [];

afterEach(async () => {
  while (sockets.length > 0) sockets.pop()!.destroy();
  while (openTransports.length > 0) await openTransports.pop()!.close();
});

async function listen(options: HttpPeerTransportOptions = {}) {
  const transport = createHttpPeerTransport(options);
  openTransports.push(transport);
  const { baseUrl } = await transport.listen(async function* () {});
  return { transport, baseUrl };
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
});

/**
 * Closing a stalled request after the request timeout bounds how long one
 * socket lives, not how many there are. Inside that window one address could
 * open as many sockets as the operating system allows, and every one costs the
 * node a file descriptor. These caps bound the count.
 */
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { connectionKey } from "../src/connection-limits.js";
import { createHttpPeerTransport, type HttpPeerTransportOptions } from "../src/index.js";

const openTransports: Array<{ close(): Promise<void> }> = [];
const sockets: Socket[] = [];

afterEach(async () => {
  while (sockets.length > 0) sockets.pop()!.destroy();
  while (openTransports.length > 0) await openTransports.pop()!.close();
});

async function listen(options: HttpPeerTransportOptions = {}): Promise<string> {
  const transport = createHttpPeerTransport(options);
  openTransports.push(transport);
  return (await transport.listen(async function* () {})).baseUrl;
}

/**
 * Opens a socket and reports whether the server kept it. One the server
 * refuses is closed straight after it connects.
 */
async function open(baseUrl: string): Promise<{ socket: Socket; kept: boolean }> {
  const { hostname, port } = new URL(baseUrl);
  const socket = connect(Number(port), hostname);
  sockets.push(socket);
  socket.resume();
  socket.on("error", () => {});
  const closed = new Promise<boolean>((resolve) => socket.once("close", () => resolve(true)));
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  // Half a request, so the socket is busy and only a cap can close it.
  socket.write("POST /v1/execute HTTP/1.1\r\nHost: x\r\n");
  const refused = await Promise.race([
    closed,
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 200)),
  ]);
  return { socket, kept: !refused };
}

describe("connection limits", () => {
  it("refuses a connection past the per-address cap", async () => {
    const baseUrl = await listen({ maxConnectionsPerAddress: 3 });

    const kept = [];
    for (let i = 0; i < 4; i += 1) kept.push((await open(baseUrl)).kept);

    expect(kept).toEqual([true, true, true, false]);
  });

  it("answers a refused connection with 503 before closing it", async () => {
    const baseUrl = await listen({ maxConnectionsPerAddress: 1 });
    await open(baseUrl);
    const { hostname, port } = new URL(baseUrl);
    const refused = connect(Number(port), hostname);
    sockets.push(refused);
    refused.on("error", () => {});
    let received = "";
    refused.on("data", (chunk) => {
      received += String(chunk);
    });

    await new Promise((resolve) => refused.once("close", resolve));

    expect(received).toMatch(/^HTTP\/1\.1 503 /);
    expect(received).toContain("Retry-After: 1");
  });

  it("gives the slot back when a connection closes", async () => {
    const baseUrl = await listen({ maxConnectionsPerAddress: 1 });
    const first = await open(baseUrl);
    expect(first.kept).toBe(true);

    first.socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect((await open(baseUrl)).kept).toBe(true);
  });

  it("refuses a connection past the total cap", async () => {
    const baseUrl = await listen({ maxConnections: 2, maxConnectionsPerAddress: 0 });

    const kept = [];
    for (let i = 0; i < 3; i += 1) kept.push((await open(baseUrl)).kept);

    expect(kept).toEqual([true, true, false]);
  });

  it("treats 0 as no per-address cap", async () => {
    const baseUrl = await listen({ maxConnectionsPerAddress: 0 });

    const kept = [];
    for (let i = 0; i < 70; i += 1) kept.push((await open(baseUrl)).kept);

    expect(kept.every(Boolean)).toBe(true);
  });

  it("still serves once a refused client backs off", async () => {
    const baseUrl = await listen({ maxConnectionsPerAddress: 2 });
    const held = [await open(baseUrl), await open(baseUrl)];
    expect((await open(baseUrl)).kept).toBe(false);

    for (const { socket } of held) socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect((await fetch(`${baseUrl}/health`)).ok).toBe(true);
  });

  it("caps loopback by default, since a same-host tunnel makes every client loopback", async () => {
    const baseUrl = await listen({ maxConnectionsPerAddress: 1 });

    expect([(await open(baseUrl)).kept, (await open(baseUrl)).kept]).toEqual([true, false]);
  });

  it("reads an IPv4-mapped entry as its IPv4 range", async () => {
    // As IPv6, ::ffff:127.0.0.0/8 would be ::/8, and exempt every client.
    const baseUrl = await listen({ maxConnectionsPerAddress: 1, uncappedAddresses: ["::ffff:10.0.0.0/8"] });

    expect([(await open(baseUrl)).kept, (await open(baseUrl)).kept]).toEqual([true, false]);
  });

  it("exempts an IPv4-mapped entry's own range", async () => {
    const baseUrl = await listen({ maxConnectionsPerAddress: 1, uncappedAddresses: ["::ffff:127.0.0.0/8"] });

    expect([(await open(baseUrl)).kept, (await open(baseUrl)).kept]).toEqual([true, true]);
  });

  it("exempts a named proxy range", async () => {
    const baseUrl = await listen({ maxConnectionsPerAddress: 1, uncappedAddresses: ["127.0.0.0/8"] });

    expect([(await open(baseUrl)).kept, (await open(baseUrl)).kept]).toEqual([true, true]);
  });

  it("still caps an address outside the named ranges", async () => {
    const baseUrl = await listen({ maxConnectionsPerAddress: 1, uncappedAddresses: ["10.0.0.0/8"] });

    expect([(await open(baseUrl)).kept, (await open(baseUrl)).kept]).toEqual([true, false]);
  });

  it("still applies the total cap to an exempt address", async () => {
    const baseUrl = await listen({
      maxConnections: 1,
      maxConnectionsPerAddress: 1,
      uncappedAddresses: ["127.0.0.1"],
    });

    expect([(await open(baseUrl)).kept, (await open(baseUrl)).kept]).toEqual([true, false]);
  });

  it.each(["not-an-ip", "10.0.0.0/33", "10.0.0.0/8/1", "::1/x"])(
    "refuses the uncapped entry %s",
    async (entry) => {
      const transport = createHttpPeerTransport({ uncappedAddresses: [entry] });

      await expect(transport.listen(async function* () {})).rejects.toThrow(
        "uncapped address is not an IP address or CIDR range",
      );
    },
  );

  it.each([
    ["maxConnectionsPerAddress", { maxConnectionsPerAddress: -1 }],
    ["maxConnectionsPerAddress", { maxConnectionsPerAddress: 1.5 }],
    ["maxConnections", { maxConnections: -1 }],
  ])("refuses an invalid %s", async (name, options) => {
    const transport = createHttpPeerTransport(options);

    await expect(transport.listen(async function* () {})).rejects.toThrow(
      `${name} must be a non-negative integer`,
    );
  });
});

describe("connectionKey", () => {
  it.each([
    ["an IPv4 address", "203.0.113.7", "203.0.113.7"],
    ["an IPv4-mapped IPv6 address", "::ffff:203.0.113.7", "203.0.113.7"],
    ["a hex IPv4-mapped IPv6 address", "::ffff:cb00:7107", "203.0.113.7"],
    ["a NAT64 address", "64:ff9b::203.0.113.7", "203.0.113.7"],
    ["a global IPv6 address, by its /64", "2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::/64"],
    ["a compressed IPv6 address", "2001:db8::1", "2001:db8:0:0::/64"],
    ["a link-local address, whole", "fe80::1%en0", "fe80:0:0:0:0:0:0:1"],
    ["a unique-local address, whole", "fd12:3456::9", "fd12:3456:0:0:0:0:0:9"],
    ["IPv6 loopback", "::1", "0:0:0:0::/64"],
    ["an unknown address", undefined, "unknown"],
  ])("keys %s", (_label, address, key) => {
    expect(connectionKey(address)).toBe(key);
  });

  it("puts two hosts in one global /64 under one key", () => {
    expect(connectionKey("2001:db8:1:2::a")).toBe(connectionKey("2001:db8:1:2:ffff::b"));
  });

  it("keeps two link-local peers apart", () => {
    // Every peer on a LAN shares fe80::/64; one bucket would cap the whole mesh.
    expect(connectionKey("fe80::a")).not.toBe(connectionKey("fe80::b"));
  });
});

describe("live connection limits and stats", () => {
  it("reports open sockets and the clients holding them", async () => {
    const transport = createHttpPeerTransport({ maxConnectionsPerAddress: 5 });
    openTransports.push(transport);
    const { baseUrl } = await transport.listen(async function* () {});
    await open(baseUrl);
    await open(baseUrl);

    expect(transport.stats()?.connections).toMatchObject({
      open: 2,
      maxConnectionsPerAddress: 5,
      refusedPerClient: 0,
      topClients: [{ client: "127.0.0.1", sockets: 2 }],
    });
    expect(transport.stats()?.executions).toEqual({ active: 0, max: 32 });
  });

  it("applies a lowered cap to the next socket, without a restart, and counts the refusal", async () => {
    const transport = createHttpPeerTransport({ maxConnectionsPerAddress: 5 });
    openTransports.push(transport);
    const { baseUrl } = await transport.listen(async function* () {});
    expect((await open(baseUrl)).kept).toBe(true);

    transport.setConnectionLimits({ maxConnectionsPerAddress: 1 });

    expect((await open(baseUrl)).kept).toBe(false);
    expect(transport.stats()?.connections.refusedPerClient).toBe(1);
  });

  it("exempts a proxy named while running", async () => {
    const transport = createHttpPeerTransport({ maxConnectionsPerAddress: 1 });
    openTransports.push(transport);
    const { baseUrl } = await transport.listen(async function* () {});
    await open(baseUrl);

    transport.setConnectionLimits({ uncappedAddresses: ["127.0.0.1"] });

    expect((await open(baseUrl)).kept).toBe(true);
  });

  it("reports nothing before it listens", () => {
    expect(createHttpPeerTransport().stats()).toBeNull();
  });
});

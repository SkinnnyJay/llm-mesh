import type { Envelope } from "@mesh/protocol";
import { describePeerTransportContract } from "@mesh/testing/transport-contract";
import { afterEach, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";
import { createLibp2pPeerTransport } from "../src/index.js";

describePeerTransportContract("libp2p (tcp + noise + yamux)", async () => ({
  listener: createLibp2pPeerTransport(),
  dialer: createLibp2pPeerTransport(),
}));

const open: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (open.length > 0) {
    await defined(open.pop()).close();
  }
});

it("listens on an ephemeral loopback TCP port and advertises its peer id", async () => {
  const transport = createLibp2pPeerTransport();
  open.push(transport);

  const { baseUrl } = await transport.listen(async function* () {});

  expect(baseUrl).toMatch(/^\/ip4\/127\.0\.0\.1\/tcp\/\d+\/p2p\/12D3Koo\w+$/);
});

it("rejects a malformed envelope without invoking the handler", async () => {
  let called = false;
  const listener = createLibp2pPeerTransport();
  const dialer = createLibp2pPeerTransport();
  open.push(listener, dialer);

  const { baseUrl } = await listener.listen(async function* () {
    yield* [];
    called = true;
  });
  const connection = await dialer.dial(baseUrl);

  const events = connection.execute({ protocol: "mesh/1" } as unknown as Envelope);
  await expect(events[Symbol.asyncIterator]().next()).rejects.toThrow(/SCHEMA_INVALID/);
  expect(called).toBe(false);
});

it("does not transmit an execute request when its signal is already aborted", async () => {
  let called = false;
  const listener = createLibp2pPeerTransport();
  const dialer = createLibp2pPeerTransport();
  open.push(listener, dialer);

  const { baseUrl } = await listener.listen(async function* () {
    yield* [];
    called = true;
  });
  const connection = await dialer.dial(baseUrl);
  const controller = new AbortController();
  controller.abort();

  const iterator = connection
    .execute({ protocol: "mesh/1" } as unknown as Envelope, { signal: controller.signal })
    [Symbol.asyncIterator]();

  await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  expect(called).toBe(false);
});

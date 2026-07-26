import type { Envelope } from "@mesh/protocol";
import { describePeerTransportContract } from "@mesh/testing/transport-contract";
import { afterEach, expect, it } from "vitest";
import { createLibp2pPeerTransport } from "../src/index.js";

describePeerTransportContract("libp2p (tcp + noise + yamux)", async () => ({
  listener: createLibp2pPeerTransport(),
  dialer: createLibp2pPeerTransport(),
}));

const open: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (open.length > 0) {
    await open.pop()!.close();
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
    called = true;
  });
  const connection = await dialer.dial(baseUrl);

  const events = connection.execute({ protocol: "mesh/1" } as unknown as Envelope);
  await expect(events[Symbol.asyncIterator]().next()).rejects.toThrow(
    /INVALID_REQUEST/,
  );
  expect(called).toBe(false);
});

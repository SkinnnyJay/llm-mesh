import { describePeerTransportContract } from "@mesh/testing/transport-contract";
import { createHttpPeerTransport } from "../src/index.js";

describePeerTransportContract("http (fastify + sse)", async () => ({
  listener: createHttpPeerTransport(),
  dialer: createHttpPeerTransport(),
}));

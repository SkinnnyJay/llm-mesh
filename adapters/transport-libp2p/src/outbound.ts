import type { Libp2p } from "@libp2p/interface";
import { peerIdFromString } from "@libp2p/peer-id";
import type { ExecutionEvent, PeerConnection } from "@mesh/protocol";
import { type Multiaddr, multiaddr } from "@multiformats/multiaddr";
import { ABORT_EVENT } from "./abort-event.js";
import { isPeerIdOnlyAddress, pickDialAddress } from "./addresses.js";
import { streamExecute } from "./client.js";
import { defined } from "./defined.js";
import type { LazyHost } from "./host.js";
import {
  BOOTSTRAP_DIAL_TIMEOUT_MS,
  CONTROL_PLANE_TIMEOUT_MS,
  type Libp2pPeerTransportOptions,
  OVER_RELAY,
} from "./types.js";
import { EXECUTE_PROTOCOL, encodeLine, readLines } from "./wire.js";

async function resolveDialTarget(
  libp2p: Libp2p,
  options: Libp2pPeerTransportOptions,
  baseUrl: string,
): Promise<Multiaddr> {
  const address = multiaddr(baseUrl);
  if (!isPeerIdOnlyAddress(address)) return address;
  if (options.dht !== true) {
    throw new Error(`libp2p transport: cannot dial peer-id-only address ${baseUrl} without dht`);
  }
  const peerId = defined(address.getComponents()[0]?.value);
  const info = await libp2p.peerRouting
    .findPeer(peerIdFromString(peerId), {
      signal: AbortSignal.timeout(BOOTSTRAP_DIAL_TIMEOUT_MS),
    })
    .catch(() => null);
  const resolved = pickDialAddress(info?.multiaddrs ?? [], peerId);
  if (resolved === null) {
    throw new Error(`libp2p transport: dht could not resolve ${baseUrl}`);
  }
  return resolved;
}

export async function dialPeer(
  host: LazyHost,
  options: Libp2pPeerTransportOptions,
  baseUrl: string,
): Promise<PeerConnection> {
  const libp2p = await host.ensure([]);
  const connection = await libp2p.dial(await resolveDialTarget(libp2p, options, baseUrl));
  // libp2p dedupes dials, so two handles to the same peer share one
  // Connection. A handle therefore owns its streams, not the connection —
  // closing the connection would tear down a sibling handle's live stream.
  // Connection lifetime belongs to the connection manager and to
  // transport.close(), which stops the host.
  const handle = new AbortController();

  return {
    execute(envelope, executeOptions): AsyncIterable<ExecutionEvent> {
      const signal =
        executeOptions?.signal === undefined
          ? handle.signal
          : AbortSignal.any([handle.signal, executeOptions.signal]);
      return streamExecute(connection.newStream(EXECUTE_PROTOCOL, OVER_RELAY), envelope, {
        ...executeOptions,
        signal,
      });
    },
    async close() {
      handle.abort();
    },
  };
}

/** One control-plane exchange: a single request line, a single answer line. */
export async function requestPeer(
  host: LazyHost,
  options: Libp2pPeerTransportOptions,
  address: string,
  protocol: string,
  payload: unknown,
) {
  // One deadline over dial, open and answer. A peer that accepts the stream
  // and never writes would otherwise hold it open forever.
  const signal = AbortSignal.timeout(options.controlPlaneTimeoutMs ?? CONTROL_PLANE_TIMEOUT_MS);
  const libp2p = await host.ensure([]);
  const target = await resolveDialTarget(libp2p, options, address);
  const connection = await libp2p.dial(target, { signal });
  const stream = await connection.newStream(protocol, { ...OVER_RELAY, signal });
  const onTimeout = (): void =>
    stream.abort(new Error(`mesh libp2p transport: ${protocol} timed out`));
  signal.addEventListener(ABORT_EVENT, onTimeout, { once: true });
  try {
    stream.send(encodeLine(payload));
    for await (const line of readLines(stream)) {
      return JSON.parse(line);
    }
    throw new Error(`mesh libp2p transport: no response on ${protocol}`);
  } finally {
    signal.removeEventListener(ABORT_EVENT, onTimeout);
    if (stream.status === "open") {
      await stream.close();
    }
  }
}

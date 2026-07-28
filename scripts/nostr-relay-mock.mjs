#!/usr/bin/env node
/**
 * nostr-relay-mock — a NIP-01 relay small enough to read in one sitting.
 *
 * It exists so a mesh can be pointed at a relay that is *not* on the public
 * internet: the multi-host proof (docker/m7-multihost) runs one inside the
 * compose topology, and a developer can run one on loopback. It enforces the
 * two relay behaviours `@mesh/discovery-nostr` depends on — signature checking
 * and addressable replacement per (pubkey, kind, `d`) — and nothing else,
 * matching `adapters/discovery-nostr/tests/fake-relay-pool.ts`, which stands in
 * for the same relay without a socket.
 *
 * It is a test double. It has no persistence, no rate limits, no NIP-42 auth,
 * and no opinion about who may publish; do not put it on a public address.
 *
 * Usage: node scripts/nostr-relay-mock.mjs [--host 127.0.0.1] [--port 7447]
 *        [--rate-limit N]          refuse publishes after N accepted events
 *        [--silent-drop]           accept OK but never store/forward
 *        [--refuse-publish]        reject every EVENT with OK false
 */

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { matchFilter } from "nostr-tools/filter";
import { verifyEvent } from "nostr-tools/pure";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** Addressable events (NIP-01) keep only the newest per (pubkey, kind, `d`). */
function isAddressable(kind) {
  return kind >= 30000 && kind < 40000;
}

function addressOf(event) {
  if (!isAddressable(event.kind)) return `id:${event.id}`;
  const dTag = event.tags.find(([name]) => name === "d")?.[1] ?? "";
  return `${event.pubkey}|${event.kind}|${dTag}`;
}

// --- the smallest RFC 6455 server that can carry JSON both ways -------------

/** Frames a server→client text message. Server frames are never masked. */
function encodeTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x81, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Pulls one frame off the front of `buffer`, or returns null when the frame is
 * still arriving. TCP hands us arbitrary slices, so the caller keeps the
 * remainder and asks again.
 */
function decodeFrame(buffer) {
  if (buffer.length < 2) return null;
  const fin = (buffer[0] & 0x80) !== 0;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;

  if (length === 126) {
    if (buffer.length < offset + 2) return null;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < offset + 8) return null;
    length = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }

  let mask;
  if (masked) {
    if (buffer.length < offset + 4) return null;
    mask = buffer.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buffer.length < offset + length) return null;

  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (mask !== undefined) {
    for (let i = 0; i < payload.length; i++) {
      payload[i] ^= mask[i % 4];
    }
  }
  return { fin, opcode, payload, rest: buffer.subarray(offset + length) };
}

// --- relay ------------------------------------------------------------------

export function startNostrRelayMock({
  host = "127.0.0.1",
  port = 7447,
  /** After this many accepted publishes, further EVENTs get OK false (rate limit). */
  rateLimit = Infinity,
  /** Acknowledge EVENT with OK true but never store or forward. */
  silentDrop = false,
  /** Reject every publish with OK false. */
  refusePublish = false,
} = {}) {
  /** @type {Map<string, object>} newest event per address */
  const stored = new Map();
  /** @type {Set<{send(msg: unknown): void, subscriptions: Map<string, object[]>}>} */
  const clients = new Set();
  let acceptedCount = 0;

  const server = createServer((_request, response) => {
    // NIP-11 asks over plain HTTP; anything else here is not a relay request.
    response.writeHead(200, { "content-type": "application/nostr+json" });
    response.end(JSON.stringify({ name: "nostr-relay-mock", supported_nips: [1] }));
  });

  server.on("upgrade", (request, socket) => {
    const key = request.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.setNoDelay(true);

    const client = {
      subscriptions: new Map(),
      send(message) {
        if (!socket.destroyed) socket.write(encodeTextFrame(JSON.stringify(message)));
      },
    };
    clients.add(client);

    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const frame = decodeFrame(buffer);
        if (frame === null) break;
        buffer = Buffer.from(frame.rest);
        if (frame.opcode === 0x8) {
          socket.end();
          return;
        }
        if (frame.opcode === 0x9) {
          socket.write(Buffer.from([0x8a, 0x00]));
          continue;
        }
        if (frame.opcode !== 0x1) continue;
        try {
          handleMessage(client, JSON.parse(frame.payload.toString("utf8")));
        } catch {
          client.send(["NOTICE", "invalid message"]);
        }
      }
    });

    const drop = () => {
      clients.delete(client);
    };
    socket.on("close", drop);
    socket.on("error", drop);
  });

  function handleMessage(client, message) {
    if (!Array.isArray(message)) return;
    const [verb] = message;

    if (verb === "EVENT") {
      const event = message[1];
      if (!verifyEvent(event)) {
        client.send(["OK", event?.id ?? "", false, "invalid: bad signature"]);
        return;
      }
      if (refusePublish) {
        client.send(["OK", event.id, false, "blocked: refuse-publish"]);
        return;
      }
      if (acceptedCount >= rateLimit) {
        client.send(["OK", event.id, false, "rate-limited: too many events"]);
        return;
      }
      if (silentDrop) {
        // Looks successful to the publisher; readers never see it.
        client.send(["OK", event.id, true, ""]);
        return;
      }
      acceptedCount += 1;
      stored.set(addressOf(event), event);
      client.send(["OK", event.id, true, ""]);
      for (const other of clients) {
        for (const [subId, filters] of other.subscriptions) {
          if (filters.some((filter) => matchFilter(filter, event))) {
            other.send(["EVENT", subId, event]);
          }
        }
      }
      return;
    }

    if (verb === "REQ") {
      const subId = message[1];
      const filters = message.slice(2);
      client.subscriptions.set(subId, filters);
      // A node browses once after binding, so history is the whole point.
      for (const event of stored.values()) {
        if (filters.some((filter) => matchFilter(filter, event))) {
          client.send(["EVENT", subId, event]);
        }
      }
      client.send(["EOSE", subId]);
      return;
    }

    if (verb === "CLOSE") {
      client.subscriptions.delete(message[1]);
      client.send(["CLOSED", message[1], ""]);
    }
  }

  return {
    listen() {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          const address = server.address();
          resolve(`ws://${host}:${address.port}`);
        });
      });
    },
    storedEvents() {
      return [...stored.values()];
    },
    async close() {
      for (const client of clients) client.send(["NOTICE", "shutting down"]);
      await new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.();
    },
  };
}

// Run as a server when invoked directly, importable as a harness otherwise.
if (import.meta.url === `file://${process.argv[1]}`) {
  const argOf = (name, fallback) => {
    const joined = process.argv.find((arg) => arg.startsWith(`--${name}=`));
    if (joined !== undefined) return joined.slice(name.length + 3);
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? fallback : process.argv[index + 1];
  };
  const relay = startNostrRelayMock({
    host: argOf("host", "127.0.0.1"),
    port: Number(argOf("port", "7447")),
    rateLimit: (() => {
      const raw = argOf("rate-limit", "");
      return raw === "" ? Infinity : Number(raw);
    })(),
    silentDrop: process.argv.includes("--silent-drop"),
    refusePublish: process.argv.includes("--refuse-publish"),
  });
  const url = await relay.listen();
  process.stdout.write(`nostr-relay-mock listening ${url}\n`);
  const stop = () => {
    void relay.close().then(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

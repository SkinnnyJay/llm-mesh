#!/usr/bin/env node
// Test double only: no persistence, auth or protective rate limits. Never expose it publicly.

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { matchFilter } from "nostr-tools/filter";
import { verifyEvent } from "nostr-tools/pure";

const ADDRESSABLE_KIND_MIN = 30_000;
const ADDRESSABLE_KIND_END = 40_000;
const FINAL_TEXT_FRAME = 0x81;
const FINAL_PONG_FRAME = 0x8a;
const Opcode = { text: 0x1, close: 0x8, ping: 0x9 };
const BASE_HEADER_BYTES = 2;
const LENGTH_IS_16_BIT = 126;
const LENGTH_IS_64_BIT = 127;
const MAX_16_BIT_LENGTH = 0xffff;
const LENGTH_16_BYTES = 2;
const LENGTH_64_BYTES = 8;
const MASK_BYTES = 4;
const HTTP_OK = 200;

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function isAddressable(kind) {
  return kind >= ADDRESSABLE_KIND_MIN && kind < ADDRESSABLE_KIND_END;
}

function addressOf(event) {
  if (!isAddressable(event.kind)) return `id:${event.id}`;
  const dTag = event.tags.find(([name]) => name === "d")?.[1] ?? "";
  return `${event.pubkey}|${event.kind}|${dTag}`;
}

function encodeTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const length = payload.length;
  let header;
  if (length < LENGTH_IS_16_BIT) {
    header = Buffer.from([FINAL_TEXT_FRAME, length]);
  } else if (length <= MAX_16_BIT_LENGTH) {
    header = Buffer.alloc(BASE_HEADER_BYTES + LENGTH_16_BYTES);
    header[0] = FINAL_TEXT_FRAME;
    header[1] = LENGTH_IS_16_BIT;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(BASE_HEADER_BYTES + LENGTH_64_BYTES);
    header[0] = FINAL_TEXT_FRAME;
    header[1] = LENGTH_IS_64_BIT;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeFrame(buffer) {
  if (buffer.length < 2) return null;
  const fin = (buffer[0] & 0x80) !== 0;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;

  if (length === LENGTH_IS_16_BIT) {
    if (buffer.length < offset + 2) return null;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === LENGTH_IS_64_BIT) {
    if (buffer.length < offset + LENGTH_64_BYTES) return null;
    length = Number(buffer.readBigUInt64BE(offset));
    offset += LENGTH_64_BYTES;
  }

  let mask;
  if (masked) {
    if (buffer.length < offset + MASK_BYTES) return null;
    mask = buffer.subarray(offset, offset + MASK_BYTES);
    offset += MASK_BYTES;
  }
  if (buffer.length < offset + length) return null;

  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (mask !== undefined) {
    for (let i = 0; i < payload.length; i++) {
      payload[i] ^= mask[i % MASK_BYTES];
    }
  }
  return { fin, opcode, payload, rest: buffer.subarray(offset + length) };
}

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
  const stored = new Map();
  const clients = new Set();
  let acceptedCount = 0;

  const server = createServer((_request, response) => {
    response.writeHead(HTTP_OK, { "content-type": "application/nostr+json" });
    response.end(JSON.stringify({ name: "nostr-relay-mock", supported_nips: [1] }));
  });

  server.on("upgrade", (request, socket) => {
    const key = request.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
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
        if (frame.opcode === Opcode.close) {
          socket.end();
          return;
        }
        if (frame.opcode === Opcode.ping) {
          socket.write(Buffer.from([FINAL_PONG_FRAME, 0]));
          continue;
        }
        if (frame.opcode !== Opcode.text) continue;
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

if (import.meta.url === `file://${process.argv[1]}`) {
  const argOf = (name, fallback) => {
    const joined = process.argv.find((arg) => arg.startsWith(`--${name}=`));
    if (joined !== undefined) return joined.slice(`--${name}=`.length);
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

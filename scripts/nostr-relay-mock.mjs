#!/usr/bin/env node
// Test double only: no persistence, auth or protective rate limits. Never expose it publicly.

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { handleMessage } from "./lib/relay-protocol.mjs";
import { decodeFrame, encodeTextFrame } from "./lib/websocket-frames.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const FINAL_PONG_FRAME = 0x8a;
const Opcode = { text: 0x1, close: 0x8, ping: 0x9 };
const HTTP_OK = 200;

/** Acts on one decoded frame. Returns false once the connection is closing. */
function receiveFrame(relay, client, socket, frame) {
  if (frame.opcode === Opcode.close) {
    socket.end();
    return false;
  }
  if (frame.opcode === Opcode.ping) {
    socket.write(Buffer.from([FINAL_PONG_FRAME, 0]));
  } else if (frame.opcode === Opcode.text) {
    try {
      handleMessage(relay, client, JSON.parse(frame.payload.toString("utf8")));
    } catch {
      client.send(["NOTICE", "invalid message"]);
    }
  }
  return true;
}

function readFrames(relay, client, socket) {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let frame = decodeFrame(buffer); frame !== null; frame = decodeFrame(buffer)) {
      buffer = Buffer.from(frame.rest);
      if (!receiveFrame(relay, client, socket, frame)) return;
    }
  });
}

function acceptUpgrade(relay, request, socket) {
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
  relay.clients.add(client);
  readFrames(relay, client, socket);

  const drop = () => {
    relay.clients.delete(client);
  };
  socket.on("close", drop);
  socket.on("error", drop);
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
  const relay = {
    rateLimit,
    silentDrop,
    refusePublish,
    stored: new Map(),
    clients: new Set(),
    acceptedCount: 0,
  };

  const server = createServer((_request, response) => {
    response.writeHead(HTTP_OK, { "content-type": "application/nostr+json" });
    response.end(JSON.stringify({ name: "nostr-relay-mock", supported_nips: [1] }));
  });
  server.on("upgrade", (request, socket) => acceptUpgrade(relay, request, socket));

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
      return [...relay.stored.values()];
    },
    async close() {
      for (const client of relay.clients) client.send(["NOTICE", "shutting down"]);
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

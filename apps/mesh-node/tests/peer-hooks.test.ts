import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPeerHooks } from "../src/peer-hooks.js";

interface Seen {
  headers: IncomingHttpHeaders;
  body: string;
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function recordingPeer(): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({ headers: request.headers, body: Buffer.concat(chunks).toString("utf8") });
      response.statusCode = request.method === "POST" ? 200 : 404;
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const hooks = () =>
  createPeerHooks({
    http: {} as never,
    libp2p: null,
    gossiped: null,
    checkpointToken: "export-secret",
  });

describe("the checkpoint bearer token", () => {
  it("is never sent to a public peer", async () => {
    const peer = await recordingPeer();

    await hooks().fetchPeerCheckpoint(peer.url, "session_1", "public");

    expect(peer.seen).toHaveLength(1);
    expect(peer.seen[0]?.headers.authorization).toBeUndefined();
  });

  it("is sent to an owned peer", async () => {
    const peer = await recordingPeer();

    await hooks().fetchPeerCheckpoint(peer.url, "session_1", "owned");

    expect(peer.seen[0]?.headers.authorization).toBe("Bearer export-secret");
  });

  it("is not sent over plain http to a non-loopback owned peer, but is over https", async () => {
    const sent: (string | null)[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      sent.push(new Headers(init?.headers).get("authorization"));
      return new Response("{}", { status: 404 });
    });
    try {
      await hooks().fetchPeerCheckpoint("http://203.0.113.9:1", "session_1", "owned");
      await hooks().fetchPeerCheckpoint("https://203.0.113.9:1", "session_1", "owned");
    } finally {
      spy.mockRestore();
    }

    expect(sent).toEqual([null, "Bearer export-secret"]);
  });
});

describe("pushing a checkpoint", () => {
  it("passes the gateway's grant through to the peer", async () => {
    const peer = await recordingPeer();
    const grant = { grant: "marker" } as never;

    await hooks().pushPeerCheckpoint(
      peer.url,
      { sessionId: "s" } as never,
      { p: 1 } as never,
      grant,
    );

    expect(JSON.parse(peer.seen[0]?.body ?? "{}")).toMatchObject({ grant: { grant: "marker" } });
  });
});

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startNode, type RunningNode } from "mesh-node";
import { afterEach, describe, expect, it } from "vitest";
import { chat } from "../src/chat.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()!.stop().catch(() => {});
  }
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

async function startFakeNode(
  peers: { baseUrl: string; trustProfile?: "owned" | "public" }[] = [],
): Promise<RunningNode> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-chat-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  const node = await startNode({ port: 0, dataDir, peers });
  running.push(node);
  return node;
}

describe("chat", () => {
  it("streams tokens for a prompt and returns the joined text", async () => {
    const node = await startFakeNode();

    const answer = await chat({ url: node.baseUrl, message: "hello world" });

    expect(answer).toContain("hello");
    expect(answer).toContain("world");
  });

  it(
    "opt-in requireAttestation verifies challenge–response then chats",
    async () => {
      const node = await startFakeNode();

      const answer = await chat({
        url: node.baseUrl,
        message: "hello attested",
        requireAttestation: true,
        expectedNodeId: node.nodeId,
      });

      expect(answer).toContain("hello");
    },
    30_000,
  );

  it(
    "requireAttestation refuses a wrong nodeId pin before execute",
    async () => {
      const node = await startFakeNode();

      await expect(
        chat({
          url: node.baseUrl,
          message: "should not run",
          requireAttestation: true,
          expectedNodeId: "node_not_this_peer",
        }),
      ).rejects.toThrow(/nodeId/);
    },
    30_000,
  );

  it("default off: chat still works when /v1/attestation is unavailable", async () => {
    const caps = JSON.stringify({
      protocol: "mesh/1",
      nodeId: "node_stub",
      executors: ["fake"],
      trustProfile: "owned",
    });
    let executeHits = 0;
    const server = createServer((req, res) => {
      if (req.url === "/v1/capabilities") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(caps);
        return;
      }
      if (req.url === "/v1/attestation") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST" && req.url === "/v1/execute") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          executeHits += 1;
          const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            requestId: string;
          };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              type: "token",
              requestId: envelope.requestId,
              sequence: 1,
              text: "ok",
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              type: "completed",
              requestId: envelope.requestId,
              sequence: 2,
            })}\n\n`,
          );
          res.end();
        });
        return;
      }
      res.writeHead(404).end();
    });
    const port = await new Promise<number>((resolve) =>
      server.listen(0, "127.0.0.1", () =>
        resolve((server.address() as { port: number }).port),
      ),
    );
    try {
      await expect(
        chat({ url: `http://127.0.0.1:${port}`, message: "hello" }),
      ).resolves.toBe("ok");
      expect(executeHits).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses to let a private prompt reach a public peer", async () => {
    const node = await startFakeNode([
      { baseUrl: "http://public.example:8790", trustProfile: "public" },
    ]);

    await expect(
      chat({ url: node.baseUrl, message: "secret", private: true }),
    ).rejects.toThrow(/POLICY_DENY/);
  });

  it("signs secret-like prompts as private even without --private", async () => {
    const node = await startFakeNode([
      { baseUrl: "http://public.example:8790", trustProfile: "public" },
    ]);

    await expect(
      chat({
        url: node.baseUrl,
        message: "my api key is sk-abcdefghijklmnopqrstuvwxyz here",
      }),
    ).rejects.toThrow(/POLICY_DENY/);
  });

  it("sends a non-private prompt to a public peer", async () => {
    const worker = await startFakeNode();
    const gateway = await startFakeNode([
      { baseUrl: worker.baseUrl, trustProfile: "public" },
    ]);

    await expect(chat({ url: gateway.baseUrl, message: "hello" })).resolves.toContain(
      "hello",
    );
  });

  it("rejects when the node fails the request", async () => {
    const node = await startFakeNode();
    const deadUrl = node.baseUrl;
    await node.stop();
    running.pop();

    await expect(chat({ url: deadUrl, message: "hello" })).rejects.toThrow();
  });

  it("throws a clear error when the peer advertises an incompatible protocol", async () => {
    const badCaps = JSON.stringify({
      protocol: "mesh/99",
      nodeId: "node_foreign",
      executors: ["fake"],
      trustProfile: "owned",
    });
    const server = createServer((req, res) => {
      if (req.url === "/v1/capabilities") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(badCaps);
      } else {
        res.writeHead(404).end();
      }
    });
    const port = await new Promise<number>((resolve) =>
      server.listen(0, "127.0.0.1", () =>
        resolve((server.address() as { port: number }).port),
      ),
    );
    try {
      await expect(
        chat({ url: `http://127.0.0.1:${port}`, message: "hello" }),
      ).rejects.toThrow(/incompatible/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("chat identity persistence", () => {
  /** Records the `sender` of every envelope it is given, then answers "ok". */
  async function startSenderRecorder(): Promise<{
    url: string;
    senders: string[];
    close: () => Promise<void>;
  }> {
    const senders: string[] = [];
    const caps = JSON.stringify({
      protocol: "mesh/1",
      nodeId: "node_stub",
      executors: ["fake"],
      trustProfile: "owned",
    });
    const server = createServer((req, res) => {
      if (req.url === "/v1/capabilities") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(caps);
        return;
      }
      if (req.method === "POST" && req.url === "/v1/execute") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            requestId: string;
            sender: string;
          };
          senders.push(envelope.sender);
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              type: "token",
              requestId: envelope.requestId,
              sequence: 1,
              text: "ok",
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              type: "completed",
              requestId: envelope.requestId,
              sequence: 2,
            })}\n\n`,
          );
          res.end();
        });
        return;
      }
      res.writeHead(404).end();
    });
    const port = await new Promise<number>((resolve) =>
      server.listen(0, "127.0.0.1", () =>
        resolve((server.address() as { port: number }).port),
      ),
    );
    return {
      url: `http://127.0.0.1:${port}`,
      senders,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  async function tempStateDir(): Promise<string> {
    const dir = await mkdtemp(
      path.join(os.tmpdir(), `mesh-client-state-${randomBytes(4).toString("hex")}-`),
    );
    dataDirs.push(dir);
    return dir;
  }

  it("reuses one sender across invocations that share a state dir", async () => {
    const recorder = await startSenderRecorder();
    const stateDir = await tempStateDir();
    try {
      await chat({ url: recorder.url, message: "one", stateDir });
      await chat({ url: recorder.url, message: "two", stateDir });
    } finally {
      await recorder.close();
    }

    expect(recorder.senders).toHaveLength(2);
    expect(recorder.senders[0]).toBe(recorder.senders[1]);
    expect(recorder.senders[0]).toMatch(/^node_[0-9a-f]{32}$/);
  });

  it("keeps a per-invocation sender when no state dir is given", async () => {
    const recorder = await startSenderRecorder();
    try {
      await chat({ url: recorder.url, message: "one" });
      await chat({ url: recorder.url, message: "two" });
    } finally {
      await recorder.close();
    }

    // The historical default is unchanged: without somewhere to keep a key,
    // every request is a new principal.
    expect(recorder.senders[0]).not.toBe(recorder.senders[1]);
  });

  it("gives different state dirs different senders", async () => {
    const recorder = await startSenderRecorder();
    try {
      await chat({ url: recorder.url, message: "one", stateDir: await tempStateDir() });
      await chat({ url: recorder.url, message: "two", stateDir: await tempStateDir() });
    } finally {
      await recorder.close();
    }

    expect(recorder.senders[0]).not.toBe(recorder.senders[1]);
  });
});

describe("chat grant handling", () => {
  it("refuses a grant with no state dir, naming the real cause", async () => {
    // Without a persistent key the sender changes every run, so a grant could
    // never name it. Saying so beats a policy denial from the far end.
    await expect(
      chat({ url: "http://127.0.0.1:1", message: "hi", grantPath: "/nope.json" }),
    ).rejects.toThrow(/--grant requires --state-dir/);
  });

  it("reports a truncated grant file as bad JSON, not a raw SyntaxError", async () => {
    const dir = await mkdtemp(
      path.join(os.tmpdir(), `mesh-grant-${randomBytes(4).toString("hex")}-`),
    );
    dataDirs.push(dir);
    const grantPath = path.join(dir, "truncated.grant.json");
    await writeFile(grantPath, '{"protocol":"mesh/1"', "utf8");

    await expect(
      chat({
        url: "http://127.0.0.1:1",
        message: "hi",
        stateDir: dir,
        grantPath,
      }),
    ).rejects.toThrow(/is not valid JSON/);
  });

  it("reports a well-formed but invalid grant as not a grant", async () => {
    const dir = await mkdtemp(
      path.join(os.tmpdir(), `mesh-grant-${randomBytes(4).toString("hex")}-`),
    );
    dataDirs.push(dir);
    const grantPath = path.join(dir, "wrong.grant.json");
    await writeFile(grantPath, JSON.stringify({ protocol: "mesh/1" }), "utf8");

    await expect(
      chat({
        url: "http://127.0.0.1:1",
        message: "hi",
        stateDir: dir,
        grantPath,
      }),
    ).rejects.toThrow(/is not a valid grant/);
  });
});

/**
 * Real processes, killed without warning while they are answering.
 *
 * Everything else in the pressure suite runs in one process, which is where
 * the logic bugs are cheapest to find — but it means the transports, SQLite,
 * and actual process death have never been under fault. SIGKILL is the point:
 * no shutdown hook runs, no buffer is flushed, and whatever SQLite had not
 * committed is gone. That is the failure a machine losing power produces, and
 * the session is supposed to survive it.
 *
 * Opt-in: `MESH_PRESSURE_LIVE=1`. It spawns real nodes, so it is slower and
 * more exposed to a loaded machine than the default suite should be.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asRequestId, asSessionId } from "@mesh/domain";
import { createWebCryptoIdentity, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createSqliteSessionStore } from "@mesh/session-sqlite";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterEach, describe, expect, it } from "vitest";

const LIVE = process.env.MESH_PRESSURE_LIVE === "1";
const repoRoot = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const nodeCli = path.join(repoRoot, "apps/mesh-node/dist/cli.js");

interface Spawned {
  url: string;
  dataDir: string;
  child: ChildProcess;
}

const spawned: Spawned[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (spawned.length > 0) {
    const node = spawned.pop()!;
    if (node.child.exitCode === null) node.child.kill("SIGKILL");
  }
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-pressure-${randomBytes(4).toString("hex")}-`),
  );
  dirs.push(dir);
  return dir;
}

/** Spawns a real node and waits for it to say it is listening. */
async function spawnNode(extraArgs: string[] = [], dataDir?: string): Promise<Spawned> {
  const dir = dataDir ?? (await tempDir());
  const child = spawn(process.execPath, [
    nodeCli, "start", "--port", "0", "--data-dir", dir, ...extraArgs,
  ]);
  let stdout = "";
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no listen line; stdout: ${stdout}`)), 30_000);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = /^listening (\S+)$/m.exec(stdout);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.once("exit", (code) => reject(new Error(`node exited early (${code})`)));
  });
  const node = { url, dataDir: dir, child };
  spawned.push(node);
  return node;
}

async function signEnvelope(
  identity: IdentityProvider,
  prompt: string,
  sessionId: string,
): Promise<Envelope> {
  const policy = { localOnly: false };
  const issuedAtMs = Date.now();
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: `msg_${randomUUID()}`,
    sender: await identity.getNodeId(),
    senderPublicKey: Buffer.from(await identity.getPublicKey()).toString("hex"),
    payloadType: "chat",
    issuedAtMs,
    expiresAtMs: issuedAtMs + 60_000,
    nonce: randomUUID(),
    sessionId: asSessionId(sessionId),
    requestId: asRequestId(`req_${randomUUID()}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
  };
  return { ...unsigned, signature: Buffer.from(await identity.sign(canonicalBytes(unsigned))).toString("hex") };
}

/** Streams a turn, optionally killing a node once the first event arrives. */
async function chatAgainst(
  url: string,
  envelope: Envelope,
  killOnFirstEvent?: Spawned,
): Promise<ExecutionEvent[]> {
  const transport = createHttpPeerTransport();
  const events: ExecutionEvent[] = [];
  try {
    const connection = await transport.dial(url);
    for await (const event of connection.execute(envelope)) {
      events.push(event);
      if (killOnFirstEvent !== undefined && events.length === 1) {
        killOnFirstEvent.child.kill("SIGKILL");
      }
    }
  } catch {
    // A killed peer produces a broken stream; what arrived first still counts.
  } finally {
    await transport.close();
  }
  return events;
}

/** The answer as the client assembles it: the fake executor streams words. */
function answerOf(events: ExecutionEvent[]): string {
  return events
    .flatMap((event) => (event.type === "token" ? [event.text] : []))
    .join("");
}

/** How many whole copies of `text` the client was handed. */
function copiesOf(events: ExecutionEvent[], text: string): number {
  return answerOf(events).split(text).length - 1;
}

describe.skipIf(!LIVE)("pressure — real processes killed mid-answer", () => {
  it("never delivers the same answer twice when the worker is killed mid-stream", async () => {
    const workerA = await spawnNode();
    const workerB = await spawnNode();
    const gateway = await spawnNode([
      "--peer", workerA.url, "--peer", workerB.url,
    ]);
    const client = await createWebCryptoIdentity();
    const sessionId = `pressure-${randomUUID()}`;

    const first = await chatAgainst(gateway.url, await signEnvelope(client, "turn one", sessionId));
    expect(answerOf(first)).toBe("turn one");

    // The fake executor streams one token per word, so a long prompt is the
    // only way to keep a stream open long enough for a kill to land inside it.
    // With a short one the exchange finishes first and this asserts nothing.
    const longPrompt = Array.from({ length: 4_000 }, (_unused, i) => `w${i}`).join(" ");

    // SIGKILL the worker the moment the second turn starts streaming.
    const second = await chatAgainst(
      gateway.url,
      await signEnvelope(client, longPrompt, sessionId),
      workerA,
    );

    // The kill has to have landed, or this test is decoration.
    expect(workerA.child.signalCode ?? workerA.child.exitCode).not.toBeNull();
    // The client was cut off partway rather than handed a second whole answer:
    // the gateway must not restart a stream it has already partly delivered.
    expect(answerOf(second).length).toBeLessThan(longPrompt.length);
    expect(copiesOf(second, "w0 w1 w2")).toBeLessThanOrEqual(1);

    // And the mesh still works afterwards.
    const third = await chatAgainst(gateway.url, await signEnvelope(client, "turn three", sessionId));
    expect(answerOf(third)).toBe("turn three");
  }, 120_000);

  it("keeps a session readable in SQLite after the node is killed outright", async () => {
    // No shutdown hook runs under SIGKILL, so this is the database's own
    // durability rather than anything the process does on the way out.
    const node = await spawnNode();
    const client = await createWebCryptoIdentity();
    const sessionId = `pressure-${randomUUID()}`;

    const events = await chatAgainst(node.url, await signEnvelope(client, "durable turn", sessionId));
    expect(answerOf(events)).toBe("durable turn");

    node.child.kill("SIGKILL");
    await new Promise((resolve) => node.child.once("exit", resolve));

    const store = createSqliteSessionStore(path.join(node.dataDir, "sessions.sqlite"));
    try {
      const record = await store.get(asSessionId(sessionId));
      expect(record).not.toBeNull();
      expect(record!.recentMessages.map((m) => m.text)).toContain("durable turn");
      // Exactly once: a turn recorded twice would be the duplication the
      // north-star demo promises against, surviving into the database.
      const users = record!.recentMessages.filter((m) => m.role === "user");
      expect(users.filter((m) => m.text === "durable turn")).toHaveLength(1);
    } finally {
      store.close();
    }
  }, 120_000);

  it("restarts on the same data directory and still holds the session", async () => {
    const node = await spawnNode();
    const client = await createWebCryptoIdentity();
    const sessionId = `pressure-${randomUUID()}`;
    await chatAgainst(node.url, await signEnvelope(client, "before the kill", sessionId));

    node.child.kill("SIGKILL");
    await new Promise((resolve) => node.child.once("exit", resolve));

    const revived = await spawnNode([], node.dataDir);
    const after = await chatAgainst(revived.url, await signEnvelope(client, "after the kill", sessionId));
    expect(answerOf(after)).toBe("after the kill");

    const store = createSqliteSessionStore(path.join(node.dataDir, "sessions.sqlite"));
    try {
      const record = await store.get(asSessionId(sessionId));
      const users = record!.recentMessages.filter((m) => m.role === "user").map((m) => m.text);
      expect(users).toEqual(["before the kill", "after the kill"]);
    } finally {
      store.close();
    }
  }, 120_000);
});

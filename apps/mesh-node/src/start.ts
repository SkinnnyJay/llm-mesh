import { mkdir } from "node:fs/promises";
import path from "node:path";
import { asSessionId } from "@mesh/domain";
import { createOllamaExecutor } from "@mesh/executor-ollama";
import { loadOrCreateIdentity } from "@mesh/identity";
import { createInProcessNode, type InProcessNode } from "@mesh/node-core";
import { createSqliteMeshStore } from "@mesh/session-sqlite";
import { createFakeExecutor } from "@mesh/testing";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { z } from "zod";

const PeerOptionSchema = z
  .object({
    baseUrl: z.url(),
    trustProfile: z.enum(["owned", "public"]).default("owned"),
  })
  .strict();

export const StartNodeOptionsSchema = z
  .object({
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(8787),
    insecure: z.boolean().default(false),
    dataDir: z.string().min(1),
    executor: z.enum(["fake", "ollama"]).default("fake"),
    ollamaUrl: z.url().default("http://127.0.0.1:11434"),
    model: z.string().min(1).default(process.env.MESH_OLLAMA_MODEL ?? "llama3.2"),
    peers: z.array(PeerOptionSchema).default([]),
  })
  .strict();

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function assertBindAllowed(host: string, insecure: boolean): void {
  if (isLoopback(host)) return;
  if (!insecure) {
    throw new Error(
      "refusing non-loopback cleartext bind; pass --insecure or use 127.0.0.1",
    );
  }
}

export type StartNodeOptions = z.input<typeof StartNodeOptionsSchema>;

export interface RunningNode {
  readonly baseUrl: string;
  readonly nodeId: string;
  stop(): Promise<void>;
}

async function healthProbe(baseUrl: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300);
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function startNode(options: StartNodeOptions): Promise<RunningNode> {
  const { host, port, insecure, dataDir, executor, ollamaUrl, model, peers } =
    StartNodeOptionsSchema.parse(options);

  assertBindAllowed(host, insecure);

  await mkdir(dataDir, { recursive: true });
  const meshStore = createSqliteMeshStore(path.join(dataDir, "sessions.sqlite"));

  const identity = await loadOrCreateIdentity(path.join(dataDir, "identity.json"));
  const nodeId = await identity.getNodeId();
  // The transport must exist before the node (which dials through it), so the
  // checkpoint routes reach the node lazily.
  let node: InProcessNode;
  const transport = createHttpPeerTransport({
    host,
    port,
    nodeId,
    getCapabilities: () => ({
      protocol: "mesh/1",
      nodeId,
      executors: [executor],
      trustProfile: "owned",
    }),
    exportCheckpoint: (sessionId) => node.exportCheckpoint(asSessionId(sessionId)),
    rehydrateCheckpoint: (checkpoint) => node.rehydrateCheckpoint(checkpoint),
  });
  node = createInProcessNode({
    identity,
    executor:
      executor === "ollama"
        ? createOllamaExecutor({ baseUrl: ollamaUrl, model })
        : createFakeExecutor(),
    replayMemory: meshStore.replayMemory,
    sessionStore: meshStore.sessionStore,
    peers,
    dial: (peerUrl) => transport.dial(peerUrl),
    probe: healthProbe,
  });

  let baseUrl: string;
  try {
    ({ baseUrl } = await transport.listen((envelope, handleOptions) =>
      node.handle(envelope, handleOptions),
    ));
  } catch (error) {
    meshStore.close();
    throw error;
  }

  return {
    baseUrl,
    nodeId: nodeId as string,
    async stop() {
      await transport.close();
      meshStore.close();
    },
  };
}

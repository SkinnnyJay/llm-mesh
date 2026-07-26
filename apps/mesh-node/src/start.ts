import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createWebCryptoIdentity } from "@mesh/identity";
import { createInProcessNode, createMemoryReplayMemory } from "@mesh/node-core";
import { createSqliteSessionStore } from "@mesh/session-sqlite";
import { createFakeExecutor } from "@mesh/testing";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { z } from "zod";

export const StartNodeOptionsSchema = z
  .object({
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(8787),
    dataDir: z.string().min(1),
  })
  .strict();

export type StartNodeOptions = z.input<typeof StartNodeOptionsSchema>;

export interface RunningNode {
  readonly baseUrl: string;
  stop(): Promise<void>;
}

export async function startNode(options: StartNodeOptions): Promise<RunningNode> {
  const { host, port, dataDir } = StartNodeOptionsSchema.parse(options);

  await mkdir(dataDir, { recursive: true });
  const sessionStore = createSqliteSessionStore(path.join(dataDir, "sessions.sqlite"));

  const identity = await createWebCryptoIdentity();
  const nodeId = await identity.getNodeId();
  const node = createInProcessNode({
    identity,
    executor: createFakeExecutor(),
    replayMemory: createMemoryReplayMemory(),
    sessionStore,
  });

  const transport = createHttpPeerTransport({ host, port, nodeId });
  let baseUrl: string;
  try {
    ({ baseUrl } = await transport.listen((envelope, handleOptions) =>
      node.handle(envelope, handleOptions),
    ));
  } catch (error) {
    sessionStore.close();
    throw error;
  }

  return {
    baseUrl,
    async stop() {
      await transport.close();
      sessionStore.close();
    },
  };
}

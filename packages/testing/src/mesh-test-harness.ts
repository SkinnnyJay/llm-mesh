import {
  createInProcessClient,
  createMemoryClientJournal,
  type InProcessClient,
} from "@mesh/client-core";
import { asSessionId } from "@mesh/domain";
import { createWebCryptoIdentity } from "@mesh/identity";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type InProcessNode,
} from "@mesh/node-core";
import {
  createMemorySessionStore,
  type SessionStore,
} from "@mesh/sessions";
import { createFakeExecutor } from "./fake-executor.js";

export class MeshTestHarness {
  readonly client: InProcessClient;

  private constructor(
    client: InProcessClient,
    readonly node: InProcessNode,
    readonly sessionStore: SessionStore,
  ) {
    this.client = client;
  }

  static async create(): Promise<MeshTestHarness> {
    const nodeIdentity = await createWebCryptoIdentity();
    const clientIdentity = await createWebCryptoIdentity();
    const sessionStore = createMemorySessionStore();
    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createFakeExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore,
    });
    const client = createInProcessClient({
      identity: clientIdentity,
      journal: createMemoryClientJournal(),
      node,
      sessionId: asSessionId("session_1"),
    });

    return new MeshTestHarness(client, node, sessionStore);
  }

  async start(): Promise<void> {}

  async stop(): Promise<void> {}
}

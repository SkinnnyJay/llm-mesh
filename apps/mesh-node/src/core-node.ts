import type { NodeId } from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import type { MeshLogger } from "@mesh/logging";
import { createInProcessNode, type InProcessNode } from "@mesh/node-core";
import type { SignedGrant } from "@mesh/protocol";
import type { createSqliteMeshStore } from "@mesh/session-sqlite";
import type { ExecutorSet } from "./executor-set.js";
import type { ParsedStartNodeOptions } from "./options.js";
import type { PeerHooks } from "./peer-hooks.js";

export interface CoreNodeParts {
  options: ParsedStartNodeOptions;
  identity: IdentityProvider;
  nodeId: NodeId;
  logger: MeshLogger;
  executors: ExecutorSet;
  store: ReturnType<typeof createSqliteMeshStore>;
  grant: SignedGrant | undefined;
  peerHooks: PeerHooks;
}

function trustOptions(parts: CoreNodeParts) {
  const { options, executors, grant } = parts;
  const { allowedCheckpointIssuers, trustedGrantRoots, deniedSenders } = options;
  return {
    ...(allowedCheckpointIssuers.length > 0 ? { allowedCheckpointIssuers } : {}),
    ...(executors.hasToolExecutor
      ? { toolExecutingExecutor: true, allowCliAgentPublic: options.allowCliAgentPublic }
      : {}),
    ...(trustedGrantRoots.length > 0
      ? { trustedGrantRoots, executorKind: executors.primary.kind }
      : {}),
    ...(deniedSenders.length > 0 ? { deniedSenders } : {}),
    ...(grant === undefined ? {} : { grant }),
    ...(options.requireCheckpointProof
      ? { requireCheckpointProof: options.requireCheckpointProof }
      : {}),
  };
}

export function createCoreNode(parts: CoreNodeParts): InProcessNode {
  const { options, identity, nodeId, logger, executors, store, peerHooks } = parts;
  return createInProcessNode({
    identity,
    logger: logger.child({ nodeId: nodeId as string }),
    executors: executors.all.map((entry) => ({
      kind: entry.kind,
      executor: entry.executor,
      ...(entry.toolExecuting ? { toolExecuting: true } : {}),
    })),
    replayMemory: store.replayMemory,
    sessionStore: store.sessionStore,
    peers: options.peers,
    ...trustOptions(parts),
    maxConcurrentPerSender: options.maxConcurrentPerSender,
    maxRequestsPerMinutePerSender: options.maxRequestsPerMinutePerSender,
    ...peerHooks,
  });
}

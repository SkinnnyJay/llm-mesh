import { asSessionId } from "@mesh/domain";
import type { InProcessNode } from "@mesh/node-core";
import type {
  CheckpointExportPolicy,
  CheckpointPushProof,
  SessionCheckpoint,
  SignedGrant,
} from "@mesh/protocol";

export interface NodeCheckpointHooks {
  exportCheckpoint: (sessionId: string) => SessionCheckpoint | null;
  checkpointExport: CheckpointExportPolicy;
  rehydrateCheckpoint: InProcessNode["rehydrateCheckpoint"];
}

/**
 * The transports must exist before the node (which dials through them), so the
 * checkpoint hooks reach the node lazily.
 */
export function createCheckpointHooks(
  getNode: () => InProcessNode,
  checkpointExport: CheckpointExportPolicy,
): NodeCheckpointHooks {
  return {
    exportCheckpoint: (sessionId) => getNode().exportCheckpoint(asSessionId(sessionId)),
    rehydrateCheckpoint: (
      checkpoint: SessionCheckpoint,
      proof?: CheckpointPushProof,
      grant?: SignedGrant,
    ) => getNode().rehydrateCheckpoint(checkpoint, proof, grant),
    checkpointExport,
  };
}

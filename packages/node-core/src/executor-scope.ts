import { MeshErrorCode, type PublicMeshError, publicError } from "@mesh/domain";
import { scopesAdmitExecutor } from "@mesh/protocol";
import type { AdmittedEnvelope } from "./admission.js";
import type { InProcessNodeOptions } from "./types.js";

export async function executorScopeDenial(
  admitted: AdmittedEnvelope,
  options: InProcessNodeOptions,
  chosen: { kind: string; toolExecuting?: boolean },
): Promise<PublicMeshError | null> {
  const isLocalSender = admitted.sender === (await options.identity.getNodeId());
  if (isLocalSender) return null;

  const grantRoots = options.trustedGrantRoots ?? [];
  if (grantRoots.length > 0) {
    const scopes = admitted.grant?.scopes;
    const admits =
      scopes !== undefined &&
      scopesAdmitExecutor(scopes, chosen.kind, chosen.toolExecuting === true);
    return admits ? null : publicError(MeshErrorCode.PolicyDeny, "executor not within grant scope");
  }

  if (chosen.toolExecuting === true && options.allowCliAgentPublic !== true) {
    return publicError(MeshErrorCode.PolicyDeny, "tool-executing executor requires owned caller");
  }
  return null;
}

export function unknownExecutorDenial(kind: string): PublicMeshError {
  return publicError(MeshErrorCode.PolicyDeny, `node does not run executor "${kind}"`);
}

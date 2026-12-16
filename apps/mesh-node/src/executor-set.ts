import { createSoftwareAttestationProvider, issueNodeProfile } from "@mesh/attest";
import type { NodeId } from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import { DEFAULT_TRUST_PROFILE, type NodeCapabilities } from "@mesh/protocol";
import { defined } from "./defined.js";
import { selectExecutor } from "./executor-factory.js";
import type { ParsedStartNodeOptions } from "./options.js";

export type SelectedExecutor = Awaited<ReturnType<typeof selectExecutor>>;

export interface ExecutorSet {
  all: SelectedExecutor[];
  primary: SelectedExecutor;
  hasToolExecutor: boolean;
}

export async function selectExecutors(options: ParsedStartNodeOptions): Promise<ExecutorSet> {
  const { ollamaUrl, model, cliAgentBinary, cliAgentAgent, cliAgentTimeoutSeconds } = options;
  const all = await Promise.all(
    options.executor.map((kind) =>
      selectExecutor({
        kind,
        ollamaUrl,
        model,
        cliAgentBinary,
        cliAgentAgent,
        cliAgentWorkspaceRoot: options.cliAgentWorkspaceRoot ?? options.dataDir,
        cliAgentTimeoutSeconds,
        cliAgentAllowedEnv: options.cliAgentAllowedEnv,
        transport: options.transport,
      }),
    ),
  );
  // The first that is not tool-executing is what an unqualified request gets,
  // and the one whose claims describe this node in its signed profile.
  const primary = defined(all.find((entry) => !entry.toolExecuting) ?? all[0]);
  return { all, primary, hasToolExecutor: all.some((entry) => entry.toolExecuting) };
}

/** What the node says about itself: capabilities, attestation evidence and signed profile. */
export function describeNode(identity: IdentityProvider, nodeId: NodeId, executors: ExecutorSet) {
  const getCapabilities = (): NodeCapabilities => ({
    protocol: "mesh/1",
    nodeId,
    executors: executors.all.map((entry) => entry.kind),
    trustProfile: DEFAULT_TRUST_PROFILE,
    ...(executors.hasToolExecutor ? { toolExecuting: true } : {}),
  });

  const attestation = createSoftwareAttestationProvider({
    identity,
    claims: executors.primary.claims,
  });

  const getProfile = () => {
    const capabilities = getCapabilities();
    const { models } = executors.primary;
    return issueNodeProfile({
      identity,
      trustProfile: capabilities.trustProfile,
      executors: capabilities.executors,
      ...(models.length > 0 ? { models: [...models] } : {}),
    });
  };

  return { getCapabilities, attestation, getProfile };
}

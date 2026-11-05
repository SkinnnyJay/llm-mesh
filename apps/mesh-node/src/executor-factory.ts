/**
 * Chooses the executor a node runs, and everything that choice implies.
 *
 * The kind of executor decides four separate things: which adapter to build,
 * whether the node advertises tool-executing capability, which models it names
 * in its profile, and what its signed self-report claims. Those were four
 * branches on the same value in four places in start.ts, so adding an executor
 * meant finding all of them. They are one decision, made once, here.
 */
import { createCliAgentExecutor, normalizeCliAgentName } from "@mesh/executor-cli-agent";
import { createOllamaExecutor, probeOllamaModelDigest } from "@mesh/executor-ollama";
import type { Executor } from "@mesh/node-core";
import { createFakeExecutor } from "@mesh/testing";
import type { ExecutorKind } from "./options.js";

export interface ExecutorChoice {
  kind: ExecutorKind;
  ollamaUrl: string;
  model: string;
  cliAgentBinary: string;
  cliAgentAgent: string;
  cliAgentWorkspaceRoot: string;
  cliAgentTimeoutSeconds: number;
  cliAgentAllowedEnv: readonly string[];
  transport: string;
}

/** One executor plus the facts a node has to report about it. */
export interface SelectedExecutor {
  readonly kind: ExecutorKind;
  readonly executor: Executor;
  /**
   * A cli-agent has file and shell access, so peers are told before they route
   * work to it. Absent for executors that only generate text.
   */
  readonly toolExecuting: boolean;
  /** Models to name in the signed profile; empty unless the executor has one. */
  readonly models: readonly string[];
  /** Claims for the signed self-report (ADR 0004: a claim, not enforcement). */
  readonly claims: Readonly<Record<string, string>>;
}

export async function selectExecutor(
  choice: ExecutorChoice,
): Promise<SelectedExecutor> {
  const { kind } = choice;
  const toolExecuting = kind === "cli-agent";
  const models = kind === "ollama" ? [choice.model] : [];

  // Probed rather than declared: the digest says which weights answered, which
  // is the one executor claim a peer can independently corroborate.
  const modelDigest =
    kind === "ollama"
      ? await probeOllamaModelDigest({ baseUrl: choice.ollamaUrl, model: choice.model })
      : undefined;

  return {
    kind,
    executor: buildExecutor(choice),
    toolExecuting,
    models,
    claims: {
      executor: kind,
      transport: choice.transport,
      ...(kind === "ollama" ? { model: choice.model } : {}),
      ...(modelDigest === undefined ? {} : { modelDigest }),
    },
  };
}

function buildExecutor(choice: ExecutorChoice): Executor {
  switch (choice.kind) {
    case "ollama":
      return createOllamaExecutor({ baseUrl: choice.ollamaUrl, model: choice.model });
    case "cli-agent":
      return createCliAgentExecutor({
        binary: choice.cliAgentBinary,
        agent: normalizeCliAgentName(choice.cliAgentAgent),
        workspaceRoot: choice.cliAgentWorkspaceRoot,
        timeoutSeconds: choice.cliAgentTimeoutSeconds,
        ...(choice.cliAgentAllowedEnv.length > 0
          ? { allowedEnv: [...choice.cliAgentAllowedEnv] }
          : {}),
      });
    case "fake":
      // Reports token usage like a real model, so the admin console has
      // something to chart on a node with no model behind it.
      return createFakeExecutor({ usage: true });
  }
}

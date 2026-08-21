import { describe, expect, it } from "vitest";
import { EXECUTOR_KINDS } from "../src/options.js";
import { selectExecutor, type ExecutorChoice } from "../src/executor-factory.js";

/**
 * The point of the factory is that one value decides four things. These assert
 * the couplings that used to live in four separate branches in start.ts — in
 * particular that only the cli-agent is announced as tool-executing, since
 * peers route on that.
 */
function choice(kind: ExecutorChoice["kind"]): ExecutorChoice {
  return {
    kind,
    // An unreachable ollama url: the digest probe must stay best-effort, so
    // selecting an executor cannot depend on the daemon being up.
    ollamaUrl: "http://127.0.0.1:1",
    model: "llama3.2",
    cliAgentBinary: "acpx",
    cliAgentAgent: "claude",
    cliAgentWorkspaceRoot: "/tmp",
    cliAgentTimeoutSeconds: 120,
    cliAgentAllowedEnv: [],
    transport: "http",
  };
}

describe("selectExecutor", () => {
  it("builds every executor kind the options allow", async () => {
    for (const kind of EXECUTOR_KINDS) {
      const selected = await selectExecutor(choice(kind));

      expect(selected.kind, kind).toBe(kind);
      expect(typeof selected.executor.execute, kind).toBe("function");
    }
  });

  it("marks only the cli-agent as tool-executing", async () => {
    const flags = await Promise.all(
      EXECUTOR_KINDS.map(async (kind) => [kind, (await selectExecutor(choice(kind))).toolExecuting] as const),
    );

    expect(Object.fromEntries(flags)).toEqual({
      fake: false,
      ollama: false,
      "cli-agent": true,
    });
  });

  it("names a model only when the executor has one", async () => {
    expect((await selectExecutor(choice("ollama"))).models).toEqual(["llama3.2"]);
    expect((await selectExecutor(choice("fake"))).models).toEqual([]);
    expect((await selectExecutor(choice("cli-agent"))).models).toEqual([]);
  });

  it("claims the executor and transport, and no model digest it could not probe", async () => {
    const selected = await selectExecutor(choice("ollama"));

    expect(selected.claims).toEqual({ executor: "ollama", transport: "http", model: "llama3.2" });
  });
});

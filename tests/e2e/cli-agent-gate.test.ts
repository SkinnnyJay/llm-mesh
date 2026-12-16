import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chat } from "../../apps/mesh-client/src/chat.js";
import { type RunningNode, startNode } from "../../apps/mesh-node/src/start.js";
import { defined } from "../support/defined.js";

const LIVE = process.env.MESH_CLI_AGENT_LIVE === "1";
const FILTER = process.env.MESH_CLI_AGENT_NAME;
const AGENTS = (FILTER ? [FILTER] : (["claude", "codex", "cursor"] as const)) as readonly (
  | "claude"
  | "codex"
  | "cursor"
)[];

const running: RunningNode[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await defined(running.pop()).stop();
  }
  while (dirs.length > 0) {
    await rm(defined(dirs.pop()), { recursive: true, force: true });
  }
});

describe.skipIf(!LIVE)("cli-agent live HTTP gate", () => {
  it("POLICY_DENYs mesh-client without --allow-cli-agent-public", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-cli-deny-"));
    dirs.push(dataDir);
    const node = await startNode({
      port: 0,
      dataDir,
      executor: "cli-agent",
      cliAgentAgent: "claude",
      cliAgentWorkspaceRoot: dataDir,
      cliAgentTimeoutSeconds: 60,
    });
    running.push(node);

    await expect(
      chat({
        url: node.baseUrl,
        message: "Reply with exactly: OK.",
        sessionId: "deny-gate",
      }),
    ).rejects.toThrow(/POLICY_DENY|policy/i);
  }, 60_000);

  it.each(AGENTS)(
    "mesh-client chat succeeds for agent %s with --allow-cli-agent-public",
    async (agent) => {
      const dataDir = await mkdtemp(path.join(os.tmpdir(), `mesh-cli-${agent}-`));
      dirs.push(dataDir);
      const node = await startNode({
        port: 0,
        dataDir,
        executor: "cli-agent",
        cliAgentAgent: agent,
        cliAgentWorkspaceRoot: dataDir,
        cliAgentTimeoutSeconds: agent === "cursor" ? 180 : 120,
        allowCliAgentPublic: true,
      });
      running.push(node);

      const answer = await chat({
        url: node.baseUrl,
        message: "Reply with exactly the three characters: OK.",
        sessionId: `allow-${agent}`,
      });
      expect(answer).toMatch(/OK/);
    },
    180_000,
  );
});

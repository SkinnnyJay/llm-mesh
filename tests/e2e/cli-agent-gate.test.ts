/**
 * Live CLI-agent gate — mesh-node HTTP + mesh-client against real ACPX agents.
 *
 * Skip by default. Enable with:
 *   MESH_CLI_AGENT_LIVE=1 npm run test:e2e -- tests/e2e/cli-agent-gate.test.ts
 *
 * Optional filter:
 *   MESH_CLI_AGENT_NAME=claude|codex|cursor
 *
 * Notes:
 * - mesh-client uses a distinct identity, so `--allow-cli-agent-public` is required
 *   even on loopback (owned-caller / toolExecuting gate).
 * - Default permissions are `--deny-all` (chat-only; no tool shell).
 */

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chat } from "../../apps/mesh-client/src/chat.js";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const LIVE = process.env["MESH_CLI_AGENT_LIVE"] === "1";
const FILTER = process.env["MESH_CLI_AGENT_NAME"];
const AGENTS = (
  FILTER ? [FILTER] : (["claude", "codex", "cursor"] as const)
) as readonly ("claude" | "codex" | "cursor")[];

const running: RunningNode[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()!.stop();
  }
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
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

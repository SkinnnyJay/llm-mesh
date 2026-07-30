import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  startLabServer,
  assertLabEnv,
  resolveLabBind,
} from "../../devtools/mesh-lab/src/server/index.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LAB_CLI = path.join(REPO, "devtools/mesh-lab/dist/cli.js");

const servers: Array<{ stop: () => Promise<void> }> = [];
const children: Array<ReturnType<typeof spawn>> = [];

afterEach(async () => {
  while (children.length > 0) {
    const child = children.pop()!;
    child.kill("SIGTERM");
  }
  while (servers.length > 0) {
    await servers.pop()!.stop();
  }
});

describe("mesh-lab env gate", () => {
  it("assertLabEnv throws without MESH_LAB=1", () => {
    const prev = process.env["MESH_LAB"];
    delete process.env["MESH_LAB"];
    expect(() => assertLabEnv()).toThrow(/MESH_LAB=1/);
    if (prev !== undefined) process.env["MESH_LAB"] = prev;
  });

  it("resolveLabBind rejects non-loopback without ALLOW_REMOTE", () => {
    const prevHost = process.env["MESH_LAB_HOST"];
    const prevAllow = process.env["MESH_LAB_ALLOW_REMOTE"];
    process.env["MESH_LAB_HOST"] = "0.0.0.0";
    delete process.env["MESH_LAB_ALLOW_REMOTE"];
    expect(() => resolveLabBind()).toThrow(/non-loopback/);
    if (prevHost === undefined) delete process.env["MESH_LAB_HOST"];
    else process.env["MESH_LAB_HOST"] = prevHost;
    if (prevAllow === undefined) delete process.env["MESH_LAB_ALLOW_REMOTE"];
    else process.env["MESH_LAB_ALLOW_REMOTE"] = prevAllow;
  });

  it("CLI exits non-zero without MESH_LAB=1", async () => {
    const child = spawn(process.execPath, [LAB_CLI, "start"], {
      env: { ...process.env, MESH_LAB: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    const code = await new Promise<number | null>((resolve) => {
      child.on("exit", (c) => resolve(c));
    });
    expect(code).toBe(1);
  });
});

describe("mesh-lab supervisor", () => {
  it(
    "seeds a ring, chats, and emits admit/forward wire events",
    { timeout: 60_000 },
    async () => {
      process.env["MESH_LAB"] = "1";
      const port = 19_000 + Math.floor(Math.random() * 1000);
      const server = await startLabServer({
        host: "127.0.0.1",
        port,
        seedDemo: true,
      });
      servers.push(server);

      const topology = (await (
        await fetch(`http://127.0.0.1:${port}/api/topology`)
      ).json()) as {
        actors: Array<{ id: string; role: string }>;
      };
      const clients = topology.actors.filter((a) => a.role === "client");
      const nodes = topology.actors.filter((a) => a.role === "node");
      expect(clients.length).toBeGreaterThanOrEqual(1);
      expect(nodes.length).toBeGreaterThanOrEqual(2);

      const clientId = clients[0]!.id;
      const chatRes = await fetch(
        `http://127.0.0.1:${port}/api/clients/${clientId}/chat`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: "lab-gate ping" }),
        },
      );
      expect(chatRes.ok).toBe(true);
      const chatBody = (await chatRes.json()) as { reply: string };
      expect(chatBody.reply.length).toBeGreaterThan(0);

      const recent = (await (
        await fetch(`http://127.0.0.1:${port}/api/events/recent`)
      ).json()) as {
        events: Array<{ kind: string; stage?: string }>;
      };
      const stages = recent.events
        .filter((e) => e.kind === "wire")
        .map((e) => e.stage);
      expect(stages).toContain("handshake");
      expect(stages).toContain("admit");
      expect(stages.some((s) => s === "forward" || s === "stream")).toBe(true);

      const nodeId = nodes[0]!.id;
      const nodeDetail = (await (
        await fetch(`http://127.0.0.1:${port}/api/actors/${nodeId}`)
      ).json()) as {
        actor: {
          role: string;
          nodeId?: string;
          baseUrl?: string;
          sessionCount?: number;
          transport?: string;
          profileVerified?: boolean;
          trustProfile?: string;
          executors?: string[];
          status?: string;
        };
      };
      expect(nodeDetail.actor.role).toBe("node");
      expect(nodeDetail.actor.status).toBe("up");
      expect(nodeDetail.actor.nodeId).toMatch(/^node_/);
      expect(nodeDetail.actor.baseUrl).toMatch(/^http/);
      expect(typeof nodeDetail.actor.sessionCount).toBe("number");
      expect(nodeDetail.actor.transport).toBe("http");
      expect(nodeDetail.actor.profileVerified).toBe(true);
      expect(nodeDetail.actor.trustProfile).toBe("owned");
      expect(nodeDetail.actor.executors?.length).toBeGreaterThan(0);

      const clientDetail = (await (
        await fetch(`http://127.0.0.1:${port}/api/actors/${clientId}`)
      ).json()) as {
        actor: {
          role: string;
          sessionId?: string;
          gatewayId?: string;
          gatewayBaseUrl?: string;
          messageCount?: number;
          turnCount?: number;
          lastRequestId?: string;
          lastPromptPreview?: string;
          lastReplyPreview?: string;
        };
      };
      expect(clientDetail.actor.role).toBe("client");
      expect(clientDetail.actor.sessionId).toMatch(/^lab_/);
      expect(clientDetail.actor.gatewayId).toBeTruthy();
      expect(clientDetail.actor.gatewayBaseUrl).toMatch(/^http/);
      expect(clientDetail.actor.messageCount).toBeGreaterThanOrEqual(1);
      expect(clientDetail.actor.turnCount).toBeGreaterThanOrEqual(1);
      expect(clientDetail.actor.lastRequestId).toMatch(/^req_/);
      expect(clientDetail.actor.lastPromptPreview).toContain("lab-gate");
      expect(clientDetail.actor.lastReplyPreview?.length).toBeGreaterThan(0);
    },
  );
});

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { asRequestId, MeshErrorCode } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/node-core";
import { describeExecutorContract } from "@mesh/testing/executor-contract";
import { describe, expect, it } from "vitest";
import { buildCliAgentArgv, createCliAgentExecutor, normalizeCliAgentName } from "../src/index.js";

const FAKE_ACPX = resolve(fileURLToPath(import.meta.url), "../../tests/bin/fake-acpx.mjs");

async function collect(events: AsyncIterable<ExecutionEvent>): Promise<ExecutionEvent[]> {
  const out: ExecutionEvent[] = [];
  for await (const ev of events) out.push(ev);
  return out;
}

function makeExecutor(agent: "claude" | "codex" | "cursor" = "claude") {
  return createCliAgentExecutor({
    binary: FAKE_ACPX,
    agent,
    workspaceRoot: "/tmp",
    omitDefaultAgentEnv: true,
    timeoutSeconds: 0,
  });
}

describe("createCliAgentExecutor — missing binary", () => {
  it("fails the request instead of crashing the process", async () => {
    const executor = createCliAgentExecutor({
      binary: "/nonexistent/acpx",
      agent: "claude",
      workspaceRoot: "/tmp",
      omitDefaultAgentEnv: true,
      timeoutSeconds: 0,
    });
    const events = await collect(
      executor.execute({ requestId: asRequestId("req_missing"), prompt: "hi" }),
    );
    expect(events.at(-1)?.type).toBe("failed");
  });
});

describe("createCliAgentExecutor — security floors", () => {
  it.each(["--agent", "--mcp-config", "--cwd", "--approve-all"] as const)(
    "rejects agent names that look like flags (%s)",
    (name) => {
      expect(() => createCliAgentExecutor({ agent: name, workspaceRoot: "/tmp" })).toThrow(
        /denied flag prefix/,
      );
    },
  );

  it("rejects unknown agent names", () => {
    expect(() => createCliAgentExecutor({ agent: "gemini", workspaceRoot: "/tmp" })).toThrow(
      /unknown agent/,
    );
  });

  it("normalizes cursor-agent → cursor", () => {
    expect(normalizeCliAgentName("cursor-agent")).toBe("cursor");
  });

  it("buildCliAgentArgv includes --auth-policy fail before the agent", () => {
    const argv = buildCliAgentArgv("claude", 120);
    expect(argv).toEqual([
      "--format",
      "json",
      "--deny-all",
      "--json-strict",
      "--auth-policy",
      "fail",
      "--timeout",
      "120",
      "claude",
      "exec",
      "-f",
      "-",
    ]);
  });

  it("maps ACP Authentication required to EXECUTOR_UNAVAILABLE with login hint", async () => {
    const executor = makeExecutor();
    const requestId = asRequestId("acp_auth");

    const events = await collect(executor.execute({ requestId, prompt: "__auth_error__" }));

    const last = events.at(-1);
    expect(last).toMatchObject({ type: "failed" });
    if (last?.type === "failed") {
      expect(last.error.code).toBe(MeshErrorCode.ExecutorUnavailable);
      expect(last.error.message).toMatch(/Authentication required/);
      expect(last.error.message).toMatch(/claude auth login/);
    }
  });

  it("streams accepted → tokens → completed using fake binary", async () => {
    const executor = makeExecutor();
    const requestId = asRequestId("security_happy");
    const events = await collect(executor.execute({ requestId, prompt: "hello world" }));
    expect(events.at(0)).toMatchObject({ type: "accepted", sequence: 0 });
    expect(events.filter((e) => e.type === "token").length).toBeGreaterThan(0);
    expect(events.at(-1)).toMatchObject({ type: "completed" });
  });

  it.each(["claude", "codex", "cursor"] as const)(
    "accepts agent %s via fake acpx",
    async (agent) => {
      const executor = makeExecutor(agent);
      const requestId = asRequestId(`agent_${agent}`);
      const events = await collect(executor.execute({ requestId, prompt: "hi" }));
      expect(events.at(-1)).toMatchObject({ type: "completed" });
    },
  );

  it("parses ACP JSON-RPC agent_message_chunk from the default fake acpx wire", async () => {
    const executor = makeExecutor();
    const requestId = asRequestId("acp_rpc");

    const events = await collect(executor.execute({ requestId, prompt: "OK" }));

    expect(
      events.filter((e) => e.type === "token").map((e) => (e.type === "token" ? e.text : "")),
    ).toEqual(["OK "]);
    expect(events.at(-1)).toMatchObject({ type: "completed" });
  });

  it("still decodes the mesh-simplified text/done dialect", async () => {
    const executor = makeExecutor();
    const requestId = asRequestId("acp_simplified");

    const events = await collect(executor.execute({ requestId, prompt: "__simplified__" }));

    expect(
      events.filter((e) => e.type === "token").map((e) => (e.type === "token" ? e.text : "")),
    ).toEqual(["bridge "]);
    expect(events.at(-1)).toMatchObject({ type: "completed" });
  });

  it("numbers a multi-token ACP stream contiguously from zero", async () => {
    const executor = makeExecutor();
    const requestId = asRequestId("acp_sequencing");

    const events = await collect(executor.execute({ requestId, prompt: "one two three" }));

    expect(events.map((event) => event.sequence)).toEqual(events.map((_event, index) => index));
    expect(events.filter((e) => e.type === "token")).toHaveLength(3);
  });

  it("forwards __error__ line as EXECUTOR_UNAVAILABLE without exposing prompt", async () => {
    const executor = makeExecutor();
    const requestId = asRequestId("security_error");
    const events = await collect(executor.execute({ requestId, prompt: "__error__" }));
    const last = events.at(-1);
    expect(last).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ExecutorUnavailable },
    });
    expect(JSON.stringify(events)).not.toContain("__error__");
  });

  it("rejects an unterminated stdout line that exceeds the memory budget", async () => {
    const executor = makeExecutor();
    const events = await collect(
      executor.execute({
        requestId: asRequestId("security_oversized_stdout"),
        prompt: "__oversized_line__",
      }),
    );

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ResourceExceeded },
    });
  });

  it("completes when the agent writes a large diagnostic stream", async () => {
    const executor = makeExecutor();
    const events = await collect(
      executor.execute({
        requestId: asRequestId("security_stderr_flood"),
        prompt: "__stderr_flood__",
      }),
    );

    expect(events.at(-1)).toMatchObject({ type: "completed" });
  });

  it("yields cancelled when aborted before spawn", async () => {
    const executor = makeExecutor();
    const controller = new AbortController();
    controller.abort();
    const requestId = asRequestId("security_pre_abort");
    const events = await collect(
      executor.execute({ requestId, prompt: "hi", signal: controller.signal }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.Cancelled },
    });
  });

  it("kills orphan child process when AbortSignal fires mid-stream", async () => {
    const executor = makeExecutor();
    const controller = new AbortController();
    const requestId = asRequestId("security_orphan_kill");
    const observed: ExecutionEvent[] = [];

    for await (const ev of executor.execute({
      requestId,
      prompt: "__hang__",
      signal: controller.signal,
    })) {
      observed.push(ev);
      if (ev.type === "token") {
        controller.abort();
      }
    }

    expect(observed.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.Cancelled },
    });
  }, 5000);

  it("failover is unsupported — no continuable context survives abort", async () => {
    const executor = makeExecutor();
    const controller = new AbortController();
    controller.abort();
    const requestId = asRequestId("failover_unsupported");

    const events = await collect(
      executor.execute({ requestId, prompt: "ping", signal: controller.signal }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ error: { code: MeshErrorCode.Cancelled } });
  });
});

it("surfaces a final error line that has no trailing newline", async () => {
  const executor = createCliAgentExecutor({
    binary: FAKE_ACPX,
    agent: "claude",
    workspaceRoot: "/tmp",
    omitDefaultAgentEnv: true,
    timeoutSeconds: 0,
  });

  const events = await collect(
    executor.execute({
      requestId: asRequestId("request_unterminated"),
      prompt: "__unterminated_error__",
    }),
  );

  expect(events.at(-1)).toMatchObject({
    type: "failed",
    error: { code: MeshErrorCode.ExecutorUnavailable },
  });
});

describeExecutorContract(
  "createCliAgentExecutor (fake acpx)",
  () =>
    createCliAgentExecutor({
      binary: FAKE_ACPX,
      agent: "claude",
      workspaceRoot: "/tmp",
      omitDefaultAgentEnv: true,
      timeoutSeconds: 0,
    }),
  { prompt: "one two three" },
);

const LIVE = process.env.MESH_CLI_AGENT_LIVE === "1";
const LIVE_FILTER = process.env.MESH_CLI_AGENT_NAME;
const LIVE_AGENTS = (
  LIVE_FILTER ? [LIVE_FILTER] : (["claude", "codex", "cursor"] as const)
) as readonly ("claude" | "codex" | "cursor")[];

describe.skipIf(!LIVE)("createCliAgentExecutor — live acpx matrix", () => {
  it.each(LIVE_AGENTS)(
    "executes a simple prompt against live agent %s",
    async (agent) => {
      const executor = createCliAgentExecutor({
        agent,
        workspaceRoot: process.cwd(),
        timeoutSeconds: agent === "cursor" ? 180 : 120,
      });
      const requestId = asRequestId(`live_${agent}`);
      const events = await collect(
        executor.execute({
          requestId,
          prompt: "Reply with exactly the three characters: OK.",
        }),
      );
      expect(events.at(0)).toMatchObject({ type: "accepted" });
      const text = events
        .filter((e): e is Extract<typeof e, { type: "token" }> => e.type === "token")
        .map((e) => e.text)
        .join("");
      expect(text).toMatch(/OK/);
      expect(events.at(-1)).toMatchObject({ type: "completed" });
    },
    180_000,
  );

  it.each(LIVE_AGENTS)(
    "cancels mid-stream against live agent %s",
    async (agent) => {
      const executor = createCliAgentExecutor({
        agent,
        workspaceRoot: process.cwd(),
        timeoutSeconds: 60,
      });
      const controller = new AbortController();
      const hard = setTimeout(() => controller.abort(), 4_000);
      const events: ExecutionEvent[] = [];
      try {
        for await (const ev of executor.execute({
          requestId: asRequestId(`live_cancel_${agent}`),
          prompt: "Write a long essay about distributed systems with at least 800 words.",
          signal: controller.signal,
        })) {
          events.push(ev);
          if (ev.type === "token") controller.abort();
        }
      } finally {
        clearTimeout(hard);
      }
      expect(events.at(-1)).toMatchObject({
        type: "failed",
        error: { code: MeshErrorCode.Cancelled },
      });
    },
    60_000,
  );
});

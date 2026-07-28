import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MeshErrorCode, asRequestId } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/node-core";
import { describeExecutorContract } from "@mesh/testing/executor-contract";
import { describe, expect, it } from "vitest";
import { createCliAgentExecutor } from "../src/index.js";

const FAKE_ACPX = resolve(
  fileURLToPath(import.meta.url),
  "../../tests/bin/fake-acpx.mjs",
);

async function collect(events: AsyncIterable<ExecutionEvent>): Promise<ExecutionEvent[]> {
  const out: ExecutionEvent[] = [];
  for await (const ev of events) out.push(ev);
  return out;
}

function makeExecutor(prompt?: string) {
  return createCliAgentExecutor({
    binary: process.execPath,   // node
    agent: FAKE_ACPX,            // node <fake-acpx.mjs> exec --format json
    workspaceRoot: "/tmp",
  });
}

// ---------------------------------------------------------------------------
// Security floor tests
// ---------------------------------------------------------------------------

describe("createCliAgentExecutor — security floors", () => {
  it("rejects --agent in the configured agent name", () => {
    expect(() =>
      createCliAgentExecutor({ agent: "--agent", workspaceRoot: "/tmp" }),
    ).toThrow(/denied flag/);
  });

  it("rejects --mcp-config in the configured agent name", () => {
    expect(() =>
      createCliAgentExecutor({ agent: "--mcp-config", workspaceRoot: "/tmp" }),
    ).toThrow(/denied flag/);
  });

  it("rejects --cwd in the configured agent name", () => {
    expect(() =>
      createCliAgentExecutor({ agent: "--cwd", workspaceRoot: "/tmp" }),
    ).toThrow(/denied flag/);
  });

  it("rejects --approve-all in the configured agent name", () => {
    expect(() =>
      createCliAgentExecutor({ agent: "--approve-all", workspaceRoot: "/tmp" }),
    ).toThrow(/denied flag/);
  });

  it("streams accepted → tokens → completed using fake binary", async () => {
    const executor = makeExecutor();
    const requestId = asRequestId("security_happy");
    const events = await collect(executor.execute({ requestId, prompt: "hello world" }));
    expect(events.at(0)).toMatchObject({ type: "accepted", sequence: 0 });
    expect(events.filter((e) => e.type === "token").length).toBeGreaterThan(0);
    expect(events.at(-1)).toMatchObject({ type: "completed" });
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
    // Prompt must not appear in the serialised events (observability invariant 9).
    expect(JSON.stringify(events)).not.toContain("__error__");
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

    // The iterator must terminate (not hang) after abort, proving tree-kill works.
    expect(observed.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.Cancelled },
    });
  }, 5000);

  it("failover is unsupported — no continuable context survives abort", async () => {
    // This test documents the explicit non-support: there is no resume API on
    // the cli-agent executor. After cancellation the executor is stateless and
    // a new call starts a fresh subprocess with no prior context. Callers that
    // need failover must not use this executor (see spec §3).
    const executor = makeExecutor();
    const controller = new AbortController();
    controller.abort();
    const requestId = asRequestId("failover_unsupported");

    // After abort the executor just yields cancelled — there is nothing to
    // "resume" because no checkpoint was captured.
    const events = await collect(
      executor.execute({ requestId, prompt: "ping", signal: controller.signal }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ error: { code: MeshErrorCode.Cancelled } });
  });
});

// ---------------------------------------------------------------------------
// Executor contract suite (behavioural invariants every Executor must honour)
// ---------------------------------------------------------------------------

describeExecutorContract(
  "createCliAgentExecutor (fake acpx)",
  () =>
    createCliAgentExecutor({
      binary: process.execPath,
      agent: FAKE_ACPX,
      workspaceRoot: "/tmp",
    }),
  { prompt: "one two three" },
);

// ---------------------------------------------------------------------------
// Live path (only when MESH_CLI_AGENT_LIVE=1 and acpx is on PATH)
// ---------------------------------------------------------------------------

const LIVE = process.env["MESH_CLI_AGENT_LIVE"] === "1";

describe.skipIf(!LIVE)("createCliAgentExecutor — live acpx", () => {
  it("executes a simple prompt against a real agent", async () => {
    const executor = createCliAgentExecutor({
      agent: "claude",
      workspaceRoot: process.cwd(),
    });
    const requestId = asRequestId("live_simple");
    const events = await collect(executor.execute({ requestId, prompt: "Say OK" }));
    expect(events.at(0)).toMatchObject({ type: "accepted" });
    expect(events.at(-1)).toMatchObject({ type: "completed" });
  }, 60_000);
});

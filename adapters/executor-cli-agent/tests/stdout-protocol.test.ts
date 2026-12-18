import { Readable } from "node:stream";
import { asRequestId, MeshErrorCode } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/node-core";
import { describe, expect, it } from "vitest";
import { createCliAgentExecutor } from "../src/index.js";
import { fakeChild, scriptedStdout } from "./fake-child.js";

async function run(lines: readonly string[], exitCode = 0): Promise<ExecutionEvent[]> {
  const executor = createCliAgentExecutor({
    agent: "claude",
    workspaceRoot: "/tmp",
    omitDefaultAgentEnv: true,
    timeoutSeconds: 0,
    spawn: (() => fakeChild(scriptedStdout(lines), exitCode)) as never,
  });

  const events: ExecutionEvent[] = [];
  for await (const event of executor.execute({
    requestId: asRequestId("req-protocol"),
    prompt: "hello",
  })) {
    events.push(event);
  }
  return events;
}

const tokens = (events: ExecutionEvent[]): string[] =>
  events.filter((e) => e.type === "token").map((e) => (e as { text: string }).text);

describe("cli-agent stdout — mesh-simplified NDJSON", () => {
  it("maps text lines to tokens and done to completed", async () => {
    const events = await run([
      `{"type":"text","text":"he"}`,
      `{"type":"text","text":"llo"}`,
      `{"type":"done"}`,
    ]);

    expect(tokens(events)).toEqual(["he", "llo"]);
    expect(events.at(-1)?.type).toBe("completed");
  });

  it("surfaces an error line as a failure carrying its message", async () => {
    const events = await run([`{"type":"error","message":"model unavailable"}`]);

    expect(events.at(-1)).toMatchObject({ type: "failed" });
    expect(JSON.stringify(events.at(-1))).toContain("model unavailable");
  });

  it("falls back to a generic message when the error line carries none", async () => {
    const events = await run([`{"type":"error"}`]);

    expect(JSON.stringify(events.at(-1))).toContain("cli-agent reported an error");
  });

  it("ignores an empty text line rather than emitting an empty token", async () => {
    const events = await run([`{"type":"text","text":""}`, `{"type":"done"}`]);

    expect(tokens(events)).toEqual([]);
  });
});

describe("cli-agent stdout — ACP JSON-RPC", () => {
  const chunk = (text: string) =>
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
    });

  it("maps agent_message_chunk updates to tokens", async () => {
    const events = await run([
      chunk("Hel"),
      chunk("lo"),
      JSON.stringify({ result: { stopReason: "end_turn" } }),
    ]);

    expect(tokens(events)).toEqual(["Hel", "lo"]);
    expect(events.at(-1)?.type).toBe("completed");
  });

  it("ignores session updates that are not message chunks", async () => {
    const events = await run([
      JSON.stringify({ method: "session/update", params: { update: { sessionUpdate: "plan" } } }),
      JSON.stringify({ result: { stopReason: "end_turn" } }),
    ]);

    expect(tokens(events)).toEqual([]);
    expect(events.at(-1)?.type).toBe("completed");
  });

  it("ignores a result without a stopReason", async () => {
    const events = await run([
      JSON.stringify({ result: { protocolVersion: 1 } }),
      chunk("after"),
      JSON.stringify({ result: { stopReason: "end_turn" } }),
    ]);

    expect(tokens(events)).toEqual(["after"]);
  });

  it("maps a JSON-RPC error to a failure", async () => {
    const events = await run([JSON.stringify({ error: { code: -32000, message: "boom" } })]);

    expect(events.at(-1)).toMatchObject({ type: "failed" });
    expect(JSON.stringify(events.at(-1))).toContain("boom");
  });

  it("points an auth failure at the login command", async () => {
    const events = await run([JSON.stringify({ error: { message: "Authentication required" } })]);

    expect(JSON.stringify(events.at(-1))).toContain("claude auth login");
  });

  it("does not append the hint twice when the agent already said it", async () => {
    const events = await run([
      JSON.stringify({ error: { message: "auth failed, run: claude auth login" } }),
    ]);

    expect(JSON.stringify(events.at(-1)).match(/claude auth login/g)).toHaveLength(1);
  });
});

describe("cli-agent stdout — malformed input", () => {
  it("skips unparseable lines instead of failing the request", async () => {
    const events = await run([
      "not json at all",
      "",
      `{"type":"text","text":"ok"}`,
      `{"type":"done"}`,
    ]);

    expect(tokens(events)).toEqual(["ok"]);
    expect(events.at(-1)?.type).toBe("completed");
  });

  it("skips lines whose shape matches nothing it knows", async () => {
    const events = await run([`{"type":"mystery"}`, `[1,2,3]`, `"bare string"`, `{"type":"done"}`]);

    expect(events.at(-1)?.type).toBe("completed");
  });

  it("truncates an overlong error message", async () => {
    const events = await run([`{"type":"error","message":"${"x".repeat(5_000)}"}`]);

    expect(JSON.stringify(events.at(-1)).length).toBeLessThan(1_000);
  });

  it("reports a non-zero exit that produced no done line", async () => {
    const events = await run([`{"type":"text","text":"partial"}`], 3);

    expect(events.at(-1)).toMatchObject({ type: "failed" });
    expect(JSON.stringify(events.at(-1))).toContain("exited with code 3");
  });

  it("completes on a clean exit that produced no done line", async () => {
    const events = await run([`{"type":"text","text":"partial"}`], 0);

    expect(events.at(-1)?.type).toBe("completed");
  });
});

describe("cli-agent stdout — chunk boundaries", () => {
  it("keeps a multibyte character that arrives split across two chunks", async () => {
    const line = Buffer.from(
      `${JSON.stringify({ type: "text", text: "héllo 日本語" })}\n{"type":"done"}\n`,
    );
    // Cut inside the 3-byte "日".
    const cut = line.indexOf(Buffer.from("日")) + 1;
    const stdout = Readable.from([line.subarray(0, cut), line.subarray(cut)], {
      objectMode: false,
    });
    const executor = createCliAgentExecutor({
      agent: "claude",
      workspaceRoot: "/tmp",
      omitDefaultAgentEnv: true,
      timeoutSeconds: 0,
      spawn: (() => fakeChild(stdout, 0)) as never,
    });

    const events: ExecutionEvent[] = [];
    for await (const event of executor.execute({
      requestId: asRequestId("req-split"),
      prompt: "hi",
    })) {
      events.push(event);
    }

    expect(tokens(events)).toEqual(["héllo 日本語"]);
  });
});

describe("cli-agent spawn failure", () => {
  it.each([
    ["a missing binary", { binary: "/nonexistent/mesh-agent-binary", workspaceRoot: "/tmp" }],
    ["an unusable working directory", { workspaceRoot: "/nonexistent/mesh-workspace" }],
  ])("reports %s as EXECUTOR_UNAVAILABLE", async (_name, overrides) => {
    const executor = createCliAgentExecutor({
      agent: "claude",
      omitDefaultAgentEnv: true,
      timeoutSeconds: 0,
      ...overrides,
    });

    const events: ExecutionEvent[] = [];
    for await (const event of executor.execute({
      requestId: asRequestId("req-enoent"),
      prompt: "hi",
    })) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ExecutorUnavailable },
    });
  });
});

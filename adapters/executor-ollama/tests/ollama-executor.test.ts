import { asRequestId, MeshErrorCode } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/node-core";
import { collect } from "@mesh/testing";
import { describeExecutorContract } from "@mesh/testing/executor-contract";
import { describe, expect, it, vi } from "vitest";
import { createOllamaExecutor, MAX_OLLAMA_STREAM_BUFFER_BYTES } from "../src/index.js";

const SECRET_PROMPT = "classified pineapple launch codes";

function ndjsonResponse(lines: readonly string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(`${line}\n`));
      }
      controller.close();
    },
  });
  return new Response(body, { status });
}

function rawResponse(text: string, status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
  return new Response(body, { status });
}

function chunk(content: string, done = false): string {
  return JSON.stringify({ model: "test-model", message: { role: "assistant", content }, done });
}

function stubFetch(responder: () => Response | Promise<Response>): typeof globalThis.fetch {
  return vi.fn(async () => responder()) as unknown as typeof globalThis.fetch;
}

describe("createOllamaExecutor", () => {
  it("streams accepted, one token per content chunk, then completed", async () => {
    const executor = createOllamaExecutor({
      fetch: stubFetch(() => ndjsonResponse([chunk("Hello"), chunk(" world"), chunk("", true)])),
    });
    const requestId = asRequestId("request_stream");

    await expect(collect(executor.execute({ requestId, prompt: "hi" }))).resolves.toEqual([
      { requestId, sequence: 0, type: "accepted" },
      { requestId, sequence: 1, type: "token", text: "Hello" },
      { requestId, sequence: 2, type: "token", text: " world" },
      { requestId, sequence: 3, type: "completed" },
    ]);
  });

  it("posts a streaming chat request to the configured base url and model", async () => {
    const fetchMock = vi.fn(async () => ndjsonResponse([chunk("ok", true)]));
    const executor = createOllamaExecutor({
      baseUrl: "http://127.0.0.1:9999/",
      model: "tiny-model",
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    await collect(executor.execute({ requestId: asRequestId("request_shape"), prompt: "hi" }));

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9999/api/chat");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      model: "tiny-model",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
  });

  it("sends prior turns as chat messages ahead of the current prompt", async () => {
    const fetchMock = vi.fn(async () => ndjsonResponse([chunk("ok", true)]));
    const executor = createOllamaExecutor({
      model: "tiny-model",
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    await collect(
      executor.execute({
        requestId: asRequestId("request_history"),
        prompt: "what is my cat called?",
        history: [
          { role: "user", text: "my cat is named Ada" },
          { role: "assistant", text: "Nice to meet Ada." },
        ],
      }),
    );

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      model: "tiny-model",
      stream: true,
      messages: [
        { role: "user", content: "my cat is named Ada" },
        { role: "assistant", content: "Nice to meet Ada." },
        { role: "user", content: "what is my cat called?" },
      ],
    });
  });

  it("ignores malformed NDJSON lines", async () => {
    const executor = createOllamaExecutor({
      fetch: stubFetch(() => ndjsonResponse(["not json", "", chunk("only"), "{", chunk("", true)])),
    });
    const requestId = asRequestId("request_malformed");

    const events = await collect(executor.execute({ requestId, prompt: "hi" }));

    expect(events.filter((event) => event.type === "token")).toEqual([
      { requestId, sequence: 1, type: "token", text: "only" },
    ]);
    expect(events.at(-1)?.type).toBe("completed");
  });

  it("fails with CANCELLED when aborted mid-stream", async () => {
    const executor = createOllamaExecutor({
      fetch: stubFetch(() => ndjsonResponse([chunk("a"), chunk("b"), chunk("c", true)])),
    });
    const requestId = asRequestId("request_cancel");
    const controller = new AbortController();
    const observed: ExecutionEvent[] = [];

    for await (const event of executor.execute({
      requestId,
      prompt: "hi",
      signal: controller.signal,
    })) {
      observed.push(event);
      if (event.type === "token") {
        controller.abort();
      }
    }

    expect(observed).toEqual([
      { requestId, sequence: 0, type: "accepted" },
      { requestId, sequence: 1, type: "token", text: "a" },
      {
        requestId,
        sequence: 2,
        type: "failed",
        error: { code: MeshErrorCode.Cancelled, message: "execution cancelled" },
      },
    ]);
  });

  it("fails with EXECUTOR_UNAVAILABLE when the daemon is unreachable", async () => {
    const executor = createOllamaExecutor({
      fetch: stubFetch(() => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
      }),
    });
    const requestId = asRequestId("request_offline");

    const events = await collect(executor.execute({ requestId, prompt: SECRET_PROMPT }));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      sequence: 0,
      type: "failed",
      error: { code: MeshErrorCode.ExecutorUnavailable },
    });
    expect(JSON.stringify(events)).not.toContain("pineapple");
  });

  it("fails with EXECUTOR_UNAVAILABLE on a non-2xx response without echoing the prompt", async () => {
    let cancelled = false;
    const executor = createOllamaExecutor({
      fetch: stubFetch(() => {
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, { status: 500 });
      }),
    });
    const requestId = asRequestId("request_500");

    const events = await collect(executor.execute({ requestId, prompt: SECRET_PROMPT }));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ExecutorUnavailable },
    });
    expect(JSON.stringify(events)).not.toContain("pineapple");
    expect(cancelled).toBe(true);
  });

  it("surfaces an Ollama error line as a failure instead of completing", async () => {
    const executor = createOllamaExecutor({
      fetch: stubFetch(() =>
        ndjsonResponse([JSON.stringify({ error: 'model "ghost" not found' })]),
      ),
    });
    const requestId = asRequestId("request_error_line");

    const events = await collect(executor.execute({ requestId, prompt: SECRET_PROMPT }));

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ExecutorUnavailable },
    });
    expect(JSON.stringify(events)).not.toContain("pineapple");
  });

  it("surfaces a final error line that has no trailing newline", async () => {
    const executor = createOllamaExecutor({
      fetch: stubFetch(() => rawResponse(JSON.stringify({ error: 'model "ghost" not found' }))),
    });
    const requestId = asRequestId("request_unterminated_error");

    const events = await collect(executor.execute({ requestId, prompt: SECRET_PROMPT }));

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ExecutorUnavailable },
    });
    expect(JSON.stringify(events)).not.toContain("pineapple");
  });

  it("emits a final token and completes when the last line has no trailing newline", async () => {
    const executor = createOllamaExecutor({
      fetch: stubFetch(() => rawResponse(`${chunk("hi")}\n${chunk(" there", true)}`)),
    });
    const requestId = asRequestId("request_unterminated_done");

    const events = await collect(executor.execute({ requestId, prompt: "greet" }));

    expect(events.map((event) => event.type)).toEqual(["accepted", "token", "token", "completed"]);
  });

  it("fails with INTERNAL when the stream breaks mid-flight", async () => {
    const executor = createOllamaExecutor({
      fetch: stubFetch(() => {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`${chunk("partial")}\n`));
            controller.error(new Error("socket hang up"));
          },
        });
        return new Response(body, { status: 200 });
      }),
    });
    const requestId = asRequestId("request_broken_stream");

    const events = await collect(executor.execute({ requestId, prompt: SECRET_PROMPT }));

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.Internal },
    });
    expect(JSON.stringify(events)).not.toContain("pineapple");
  });

  it("bounds an unterminated streamed line and cancels the response reader", async () => {
    let cancelled = false;
    const executor = createOllamaExecutor({
      fetch: stubFetch(() => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(MAX_OLLAMA_STREAM_BUFFER_BYTES + 1));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, { status: 200 });
      }),
    });

    const events = await collect(
      executor.execute({ requestId: asRequestId("request_oversized"), prompt: "hi" }),
    );

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ResourceExceeded },
    });
    expect(cancelled).toBe(true);
  });
});

describeExecutorContract("createOllamaExecutor (mock fetch)", () =>
  createOllamaExecutor({
    fetch: stubFetch(() => ndjsonResponse([chunk("one"), chunk(" two"), chunk(" three", true)])),
  }),
);

describeExecutorContract("createOllamaExecutor (mock fetch, reporting usage)", () =>
  createOllamaExecutor({
    fetch: stubFetch(() =>
      ndjsonResponse([
        chunk("one"),
        chunk(" two"),
        JSON.stringify({ model: "test-model", done: true, prompt_eval_count: 3, eval_count: 2 }),
      ]),
    ),
  }),
);

describe("ollama execution deadline", () => {
  it("fails a request whose model stalls instead of holding the slot", async () => {
    const TIMEOUT_MS = 100;
    const stalling = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
            once: true,
          });
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const executor = createOllamaExecutor({ fetch: stalling, timeoutMs: TIMEOUT_MS });
    const startedAt = Date.now();

    const events = await collect(
      executor.execute({ requestId: asRequestId("request_stall"), prompt: "hi" }),
    );

    expect(events.at(-1)?.type).toBe("failed");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(TIMEOUT_MS * 0.75);
  });
});

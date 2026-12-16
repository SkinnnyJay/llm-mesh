import { SpanStatusCode, trace } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";
import { getMeshTracer, noopTracer } from "../src/index.js";

let provider: BasicTracerProvider | null = null;
let exporter: InMemorySpanExporter;

function setupInMemoryProvider(): InMemorySpanExporter {
  exporter = new InMemorySpanExporter();
  provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  trace.setGlobalTracerProvider(provider);
  return exporter;
}

afterEach(async () => {
  if (provider !== null) {
    await provider.shutdown();
    trace.disable();
    provider = null;
  }
});

describe("noopTracer", () => {
  it("never throws when starting spans repeatedly", () => {
    const tracer = noopTracer();
    for (let i = 0; i < 100; i++) {
      const span = tracer.startSpan("mesh.client.request", { requestId: `req_${i}` });
      span.setError("test-error");
      span.end();
    }
  });

  it("returns a noop span that ignores all calls", () => {
    const tracer = noopTracer();
    const span = tracer.startSpan("mesh.request.admit");
    expect(() => {
      span.setError("ERR");
      span.end();
      span.end();
    }).not.toThrow();
  });
});

describe("getMeshTracer — no SDK", () => {
  it("returns a working tracer without any SDK registered", () => {
    const tracer = getMeshTracer("mesh-test-no-sdk");
    const span = tracer.startSpan("mesh.client.request", { requestId: "req_1" });
    expect(() => {
      span.setError("POLICY_DENY");
      span.end();
    }).not.toThrow();
  });
});

function spansToSafeJson(spans: ReturnType<InMemorySpanExporter["getFinishedSpans"]>): string {
  return JSON.stringify(
    spans.map((s) => ({ name: s.name, attributes: s.attributes, status: s.status })),
  );
}

describe("privacy gate", () => {
  const DISTINCTIVE_PROMPT = "ultra-secret-xyzzy-99871-never-in-spans";

  beforeEach(() => {
    setupInMemoryProvider();
  });

  it("strips a prompt smuggled through setError at runtime", () => {
    const tracer = getMeshTracer("mesh-privacy-status-test");
    const span = tracer.startSpan("mesh.client.request", { requestId: "req_priv_2" });
    span.setError(`EXECUTOR_UNAVAILABLE: ${DISTINCTIVE_PROMPT}`);
    span.end();

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spansToSafeJson(spans)).not.toContain(DISTINCTIVE_PROMPT);
    expect(defined(spans[0]).status.code).toBe(SpanStatusCode.ERROR);
  });

  it("keeps a well-formed error code", () => {
    const tracer = getMeshTracer("mesh-privacy-status-ok");
    const span = tracer.startSpan("mesh.client.request", { requestId: "req_priv_3" });
    span.setError("POLICY_DENY");
    span.end();

    expect(defined(exporter.getFinishedSpans()[0]).status.message).toBe("POLICY_DENY");
  });

  it("strips unknown attribute keys (including prompt-shaped fields) at runtime", () => {
    const tracer = getMeshTracer("mesh-privacy-filter-test");

    tracer
      .startSpan("mesh.client.request", {
        requestId: "req_priv_1",
        sessionId: "session_priv_1",
        peer: "http://peer.local:8787",
        prompt: DISTINCTIVE_PROMPT,
        message: DISTINCTIVE_PROMPT,
        payload: DISTINCTIVE_PROMPT,
      } as unknown as import("../src/index.js").SafeSpanAttributes)
      .end();

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const json = spansToSafeJson(spans);
    expect(json).not.toContain(DISTINCTIVE_PROMPT);
    expect(Object.keys(defined(spans[0]).attributes).sort()).toEqual([
      "mesh.peer",
      "mesh.request_id",
      "mesh.session_id",
    ]);
  });
});

describe("attribute allowlist", () => {
  beforeEach(() => {
    setupInMemoryProvider();
  });

  it("only requestId, sessionId, peer appear as attributes", () => {
    const tracer = getMeshTracer("mesh-allowlist-test");

    tracer
      .startSpan("mesh.client.request", {
        requestId: "req_123",
        sessionId: "sess_456",
        peer: "http://node-b:8787",
      })
      .end();

    const [span] = exporter.getFinishedSpans();
    expect(span).toBeDefined();
    const attrKeys = Object.keys(defined(span).attributes);
    expect(attrKeys).toEqual(
      expect.arrayContaining(["mesh.request_id", "mesh.session_id", "mesh.peer"]),
    );
    expect(attrKeys.every((k) => k.startsWith("mesh."))).toBe(true);
  });

  it("undefined attributes are omitted from the span", () => {
    const tracer = getMeshTracer("mesh-optional-attrs-test");

    tracer.startSpan("mesh.request.admit", { requestId: "req_789" }).end();

    const [span] = exporter.getFinishedSpans();
    expect(span).toBeDefined();
    const attrKeys = Object.keys(defined(span).attributes);
    expect(attrKeys).toContain("mesh.request_id");
    expect(attrKeys).not.toContain("mesh.session_id");
    expect(attrKeys).not.toContain("mesh.peer");
  });
});

describe("export failure isolation", () => {
  it("end() does not throw even when the span was ended before", () => {
    const tracer = getMeshTracer("mesh-double-end-test");
    const span = tracer.startSpan("mesh.client.request");
    span.end();
    expect(() => span.end()).not.toThrow();
  });
});

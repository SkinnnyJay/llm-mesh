import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { getMeshTracer, noopTracer } from "../src/index.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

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
    // Reset back to noop provider so test isolation is maintained.
    trace.disable();
    provider = null;
  }
});

// ---------------------------------------------------------------------------
// noopTracer
// ---------------------------------------------------------------------------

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
      span.end(); // idempotent
    }).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// getMeshTracer — default (no SDK registered)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Privacy gate — runtime allowlist filter
// ---------------------------------------------------------------------------

/** Serialise only the observable parts of a span (name + attributes). */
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
    // setError is the one span field a caller supplies freely. It is meant to
    // carry a MeshErrorCode; nothing stopped it carrying a prompt, and the
    // status is exported to the collector like any other span data.
    const tracer = getMeshTracer("mesh-privacy-status-test");
    const span = tracer.startSpan("mesh.client.request", { requestId: "req_priv_2" });
    span.setError(`EXECUTOR_UNAVAILABLE: ${DISTINCTIVE_PROMPT}`);
    span.end();

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spansToSafeJson(spans)).not.toContain(DISTINCTIVE_PROMPT);
    // The error itself must still be recorded — only the prose is dropped.
    expect(spans[0]!.status.code).toBe(SpanStatusCode.ERROR);
  });

  it("keeps a well-formed error code", () => {
    const tracer = getMeshTracer("mesh-privacy-status-ok");
    const span = tracer.startSpan("mesh.client.request", { requestId: "req_priv_3" });
    span.setError("POLICY_DENY");
    span.end();

    expect(exporter.getFinishedSpans()[0]!.status.message).toBe("POLICY_DENY");
  });

  it("strips unknown attribute keys (including prompt-shaped fields) at runtime", () => {
    const tracer = getMeshTracer("mesh-privacy-filter-test");

    // Simulate a buggy caller smuggling prompt text past TypeScript.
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
    expect(Object.keys(spans[0]!.attributes).sort()).toEqual([
      "mesh.peer",
      "mesh.request_id",
      "mesh.session_id",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Attribute allowlist
// ---------------------------------------------------------------------------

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
    const attrKeys = Object.keys(span!.attributes);
    expect(attrKeys).toEqual(
      expect.arrayContaining(["mesh.request_id", "mesh.session_id", "mesh.peer"]),
    );
    // No extra keys that could carry sensitive data
    expect(attrKeys.every((k) => k.startsWith("mesh."))).toBe(true);
  });

  it("undefined attributes are omitted from the span", () => {
    const tracer = getMeshTracer("mesh-optional-attrs-test");

    tracer.startSpan("mesh.request.admit", { requestId: "req_789" }).end();

    const [span] = exporter.getFinishedSpans();
    expect(span).toBeDefined();
    const attrKeys = Object.keys(span!.attributes);
    expect(attrKeys).toContain("mesh.request_id");
    expect(attrKeys).not.toContain("mesh.session_id");
    expect(attrKeys).not.toContain("mesh.peer");
  });
});

// ---------------------------------------------------------------------------
// Export failure isolation
// ---------------------------------------------------------------------------

describe("export failure isolation", () => {
  it("end() does not throw even when the span was ended before", () => {
    const tracer = getMeshTracer("mesh-double-end-test");
    const span = tracer.startSpan("mesh.client.request");
    span.end();
    expect(() => span.end()).not.toThrow();
  });
});

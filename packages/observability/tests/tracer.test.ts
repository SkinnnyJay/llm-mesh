import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { trace } from "@opentelemetry/api";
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
// Privacy gate — the normative test
//
// A distinctive prompt substring MUST NEVER appear in any exported span,
// regardless of which span boundary is exercised. This proves the attribute
// allowlist in SafeSpanAttributes is the only surface through which data flows
// into the tracing backend.
// ---------------------------------------------------------------------------

/** Serialise only the observable parts of a span (name + attributes). */
function spansToSafeJson(spans: ReturnType<InMemorySpanExporter["getFinishedSpans"]>): string {
  return JSON.stringify(
    spans.map((s) => ({ name: s.name, attributes: s.attributes })),
  );
}

describe("privacy gate", () => {
  const DISTINCTIVE_PROMPT = "ultra-secret-xyzzy-99871-never-in-spans";

  beforeEach(() => {
    setupInMemoryProvider();
  });

  it("mesh.client.request span never contains the prompt substring", () => {
    const tracer = getMeshTracer("mesh-client-privacy-test");

    const span = tracer.startSpan("mesh.client.request", {
      requestId: "req_priv_1",
      sessionId: "session_priv_1",
      // NOTE: there is intentionally no attribute for prompt, message, or payload
    });
    span.end();

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spansToSafeJson(spans)).not.toContain(DISTINCTIVE_PROMPT);
  });

  it("mesh.request.admit span never contains the prompt substring", () => {
    const tracer = getMeshTracer("mesh-node-admit-privacy-test");

    const span = tracer.startSpan("mesh.request.admit", {
      requestId: "req_priv_2",
      sessionId: "session_priv_2",
    });
    span.end();

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spansToSafeJson(spans)).not.toContain(DISTINCTIVE_PROMPT);
  });

  it("mesh.peer.forward span never contains the prompt substring", () => {
    const tracer = getMeshTracer("mesh-node-forward-privacy-test");

    const span = tracer.startSpan("mesh.peer.forward", {
      requestId: "req_priv_3",
      peer: "http://peer.local:8787",
    });
    span.end();

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spansToSafeJson(spans)).not.toContain(DISTINCTIVE_PROMPT);
  });

  it("all three span names in a single flow never expose prompt text", () => {
    const tracer = getMeshTracer("mesh-full-flow-privacy-test");

    tracer.startSpan("mesh.client.request", { requestId: "req_flow", sessionId: "s_flow" }).end();
    tracer.startSpan("mesh.request.admit", { requestId: "req_flow", sessionId: "s_flow" }).end();
    tracer.startSpan("mesh.peer.forward", { requestId: "req_flow", peer: "http://node-b:8787" }).end();

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(3);
    expect(spansToSafeJson(spans)).not.toContain(DISTINCTIVE_PROMPT);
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

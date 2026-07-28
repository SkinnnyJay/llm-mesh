import { SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";

/**
 * The only attributes a mesh span may carry. This allowlist is normative:
 * prompt text, model output, session transcripts, secrets, and payload content
 * must never appear as span attributes (invariant 9).
 */
export interface SafeSpanAttributes {
  requestId?: string | undefined;
  sessionId?: string | undefined;
  peer?: string | undefined;
}

/** Minimal span handle returned by MeshTracer. */
export interface MeshSpan {
  end(): void;
  setError(code: string): void;
}

/** Thin tracing port. Core packages accept this interface; they do not import OTel SDK types. */
export interface MeshTracer {
  startSpan(name: string, attributes?: SafeSpanAttributes): MeshSpan;
}

const NOOP_SPAN: MeshSpan = {
  end() {},
  setError() {},
};

/** Pure noop — zero allocation, zero OTel involvement. The safe default. */
export function noopTracer(): MeshTracer {
  return { startSpan: () => NOOP_SPAN };
}

function wrapOtelTracer(otelTracer: Tracer): MeshTracer {
  return {
    startSpan(name, attributes = {}) {
      const otelAttrs: Record<string, string> = {};
      if (attributes.requestId !== undefined) otelAttrs["mesh.request_id"] = attributes.requestId;
      if (attributes.sessionId !== undefined) otelAttrs["mesh.session_id"] = attributes.sessionId;
      if (attributes.peer !== undefined) otelAttrs["mesh.peer"] = attributes.peer;

      let span = otelTracer.startSpan(name, { attributes: otelAttrs });
      return {
        end() {
          try {
            span.end();
          } catch {
            // Export failure must not propagate to callers (invariant: mesh operation cannot be
            // interrupted by an observability side-effect).
          }
        },
        setError(code) {
          try {
            span.setStatus({ code: SpanStatusCode.ERROR, message: code });
          } catch {
            // Same guard.
          }
        },
      };
    },
  };
}

/**
 * Returns a MeshTracer backed by the global OpenTelemetry tracer registry.
 *
 * When no SDK has been registered (the default), the OTel API returns a noop
 * tracer and this function behaves identically to `noopTracer()`. Apps that
 * want real spans register an SDK provider before calling this.
 */
export function getMeshTracer(name: string): MeshTracer {
  return wrapOtelTracer(trace.getTracer(name));
}

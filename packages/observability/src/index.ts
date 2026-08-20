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
  /**
   * Records a failure. `code` must be a MeshErrorCode — the SCREAMING_SNAKE
   * wire code, nothing else. It is the one span field a caller supplies
   * freely, and it is exported to the collector like any other span data, so
   * anything that is not shaped like a code is dropped at runtime (the same
   * posture as {@link SafeSpanAttributes}, which is filtered rather than
   * merely typed). The status is still recorded; only the prose is lost.
   */
  setError(code: string): void;
}

/** Wire error codes are SCREAMING_SNAKE and short; prompts are not. */
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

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
            span.setStatus(
              ERROR_CODE_PATTERN.test(code)
                ? { code: SpanStatusCode.ERROR, message: code }
                : { code: SpanStatusCode.ERROR },
            );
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

/**
 * Spans are exported to a collector, so anything a caller can put in one leaves
 * the process. `setError` is the single field a caller supplies freely, which
 * makes it the one place prose could ride out under invariant 9.
 */
import { trace } from "@opentelemetry/api";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { getMeshTracer } from "../src/index.js";

afterEach(() => {
  trace.disable();
});

/** Records what actually reaches the exporter. */
function recordingProvider() {
  const statuses: { code: number; message?: string }[] = [];
  const attributes: Record<string, unknown>[] = [];
  const tracer = {
    startSpan(_name: string, options?: { attributes?: Record<string, unknown> }) {
      attributes.push(options?.attributes ?? {});
      return {
        setStatus(status: { code: number; message?: string }) {
          statuses.push(status);
        },
        end() {},
      };
    },
  };
  return { tracer, statuses, attributes };
}

describe("span properties", () => {
  it("never lets prose reach the collector through setError", () => {
    const { tracer, statuses } = recordingProvider();
    trace.setGlobalTracerProvider({ getTracer: () => tracer } as never);

    {
      fc.assert(
        fc.property(fc.string(), (text) => {
          statuses.length = 0;
          const span = getMeshTracer("test").startSpan("mesh.test");
          span.setError(text);
          span.end();

          const message = statuses.at(-1)?.message;
          // Either the code shape was honoured verbatim, or nothing was said.
          if (message !== undefined) {
            expect(message).toMatch(/^[A-Z][A-Z0-9_]{0,63}$/);
            expect(message).toBe(text);
          }
        }),
        { numRuns: 300 },
      );
    }
  });

  it("carries only the three named attributes", () => {
    const { tracer, attributes } = recordingProvider();
    trace.setGlobalTracerProvider({ getTracer: () => tracer } as never);

    {
      fc.assert(
        fc.property(
          fc.dictionary(fc.string({ minLength: 1 }), fc.string(), { maxKeys: 8 }),
          (extra) => {
            attributes.length = 0;
            getMeshTracer("test")
              .startSpan("mesh.test", {
                requestId: "req_1",
                ...extra,
              } as never)
              .end();

            // Exported under a mesh.* namespace, and only these three: an
            // unknown key handed in must not reach the collector at all.
            const seen = Object.keys(attributes.at(-1) ?? {});
            expect(
              seen.every((key) =>
                ["mesh.request_id", "mesh.session_id", "mesh.peer"].includes(key),
              ),
            ).toBe(true);
            expect(seen).toContain("mesh.request_id");
          },
        ),
        { numRuns: 200 },
      );
    }
  });
});

import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";

/**
 * Registers an OTLP HTTP trace exporter when `MESH_OTEL_ENDPOINT` is set.
 * Must be called before `startNode` to ensure spans are captured from the start.
 *
 * If the endpoint is absent or export fails, the global OTel registry stays noop
 * and mesh operation continues normally (invariant: observability never blocks requests).
 *
 * @returns a shutdown function, or a no-op if OTLP is not configured.
 */
export function bootstrapOtel(
  env: NodeJS.ProcessEnv = process.env,
): () => Promise<void> {
  const endpoint = env["MESH_OTEL_ENDPOINT"];
  if (endpoint === undefined || endpoint === "") {
    return () => Promise.resolve();
  }

  const exporter = new OTLPTraceExporter({ url: `${endpoint}/v1/traces` });
  const provider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  provider.register();

  return () => provider.shutdown().catch(() => {});
}

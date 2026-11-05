import { MeshErrorCode, asRequestId } from "@mesh/domain";
import type { ExecutionEvent, Executor, ExecutorRequest } from "@mesh/node-core";
import { ExecutionEventSchema } from "@mesh/protocol";
import { describe, expect, it } from "vitest";

export async function collectEvents(
  executor: Executor,
  request: ExecutorRequest,
): Promise<ExecutionEvent[]> {
  const events: ExecutionEvent[] = [];
  for await (const event of executor.execute(request)) {
    events.push(event);
  }
  return events;
}

export interface ExecutorContractOptions {
  /** Prompt the executor must answer with at least two token events. */
  prompt?: string;
}

/**
 * Behavioural contract every {@link Executor} adapter must satisfy.
 */
export function describeExecutorContract(
  name: string,
  factory: () => Executor | Promise<Executor>,
  options: ExecutorContractOptions = {},
): void {
  const prompt = options.prompt ?? "one two three";

  describe(`Executor contract: ${name}`, () => {
    it("streams accepted, then tokens, then completed", async () => {
      const executor = await factory();
      const requestId = asRequestId("contract_happy_path");

      const events = await collectEvents(executor, { requestId, prompt });

      expect(events.at(0)).toMatchObject({ type: "accepted", sequence: 0 });
      expect(events.filter((event) => event.type === "token").length).toBeGreaterThan(0);
      expect(events.at(-1)).toMatchObject({ type: "completed" });
    });

    it("reports usage at most once, before the end, in a shape the wire accepts", async () => {
      // ADR 0026: usage is optional, but an executor that reports it must
      // report it once, ahead of the terminal event, so a node can record it
      // and a client never sees a figure after the stream has ended.
      const executor = await factory();
      const requestId = asRequestId("contract_usage");

      const events = await collectEvents(executor, { requestId, prompt });

      for (const event of events) {
        expect(ExecutionEventSchema.safeParse(event).success).toBe(true);
      }
      const usage = events.flatMap((event, index) => (event.type === "usage" ? [index] : []));
      expect(usage.length).toBeLessThanOrEqual(1);
      if (usage.length === 1) expect(usage[0]).toBeLessThan(events.length - 1);
    });

    it("echoes the request id and numbers events contiguously from zero", async () => {
      const executor = await factory();
      const requestId = asRequestId("contract_sequencing");

      const events = await collectEvents(executor, { requestId, prompt });

      for (const [index, event] of events.entries()) {
        expect(event.requestId).toBe(requestId);
        expect(event.sequence).toBe(index);
      }
    });

    it("ends with a cancelled failure when aborted mid-stream", async () => {
      const executor = await factory();
      const requestId = asRequestId("contract_cancel");
      const controller = new AbortController();
      const events: ExecutionEvent[] = [];

      for await (const event of executor.execute({
        requestId,
        prompt,
        signal: controller.signal,
      })) {
        events.push(event);
        if (event.type === "token") {
          controller.abort();
        }
      }

      expect(events.at(-1)).toMatchObject({
        type: "failed",
        error: { code: MeshErrorCode.Cancelled },
      });
    });
  });
}

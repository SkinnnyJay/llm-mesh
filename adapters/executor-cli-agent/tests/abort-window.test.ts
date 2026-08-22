import type { Readable } from "node:stream";
import { asRequestId } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/node-core";
import { describe, expect, it, vi } from "vitest";
import { createCliAgentExecutor } from "../src/index.js";
import { fakeChild, silentStdout } from "./fake-child.js";

/**
 * The executor checks `signal.aborted` before spawning and registers its
 * "abort" listener after. A signal aborting between those points emits nothing
 * the listener can hear — an already-aborted signal never fires "abort".
 *
 * The visible symptom is a hang, not a leaked process. Cancellation is only
 * noticed inside the stdout loop, which is checked per chunk; a child that has
 * not written yet leaves the loop parked on a pipe that only the (unregistered)
 * abort handler would have closed. So the generator never returns, and the
 * `finally` that would have reaped the child never runs either.
 *
 * That window is a few statements wide and unreachable by racing a real
 * subprocess. The injected spawn is the seam: it runs exactly where the real
 * spawn does, so aborting inside it lands in the window every time.
 */

const FAKE_PID = 424_242;

async function collect(events: AsyncIterable<ExecutionEvent>): Promise<ExecutionEvent[]> {
  const out: ExecutionEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe("cli-agent executor — abort inside the spawn window", () => {
  it("cancels instead of hanging when the signal aborts during spawn", async () => {
    const controller = new AbortController();
    const stdout: Readable = silentStdout();
    const killed: Array<[number, string | number]> = [];

    // A real SIGKILL closes the child's stdout, which is what lets the loop
    // finish. Mirroring that here is what makes the hang observable.
    const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, sig: string) => {
      killed.push([pid, sig]);
      stdout.push(null);
      return true;
    }) as never);

    try {
      const executor = createCliAgentExecutor({
        agent: "claude",
        workspaceRoot: "/tmp",
        omitDefaultAgentEnv: true,
        timeoutSeconds: 0,
        // Past the pre-spawn check, before the listener exists.
        spawn: (() => {
          controller.abort();
          return fakeChild(stdout);
        }) as never,
      });

      const events = await collect(
        executor.execute({
          requestId: asRequestId("req-abort-window"),
          prompt: "hello",
          signal: controller.signal,
        }),
      );

      expect(events.at(-1)).toMatchObject({ type: "failed" });
      // Negative pid is the whole process group — the reason it spawns detached.
      expect(killed[0]).toEqual([-FAKE_PID, "SIGKILL"]);
    } finally {
      kill.mockRestore();
    }
    // A regression hangs. Fail in seconds rather than sitting on the project's
    // 30s budget, which exists for tests that spawn real nodes.
  }, 5_000);
});

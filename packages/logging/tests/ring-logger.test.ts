import { describe, expect, it } from "vitest";
import { createMemoryLogger, createRingLogger, teeLoggers } from "../src/index.js";

describe("ring logger", () => {
  it("keeps only the newest entries, oldest first", () => {
    const ring = createRingLogger({ limit: 2 });

    ring.logger.info({ event: "request.admitted", requestId: "a" });
    ring.logger.info({ event: "request.admitted", requestId: "b" });
    ring.logger.info({ event: "request.admitted", requestId: "c" });

    expect(ring.entries().map((entry) => entry.meta["requestId"])).toEqual(["b", "c"]);
  });

  it("drops fields outside the allowlist, like every other sink", () => {
    const ring = createRingLogger();

    ring.logger.info({ event: "request.admitted", prompt: "the secret plan" });

    expect(JSON.stringify(ring.entries())).not.toContain("the secret plan");
  });

  it("tees entries to every logger, children included", () => {
    const first = createMemoryLogger();
    const ring = createRingLogger();
    const both = teeLoggers(first.logger, ring.logger).child({ component: "mesh-node" });

    both.warn({ event: "peer.unavailable" });

    expect(first.entries).toHaveLength(1);
    expect(ring.entries()).toHaveLength(1);
    expect(ring.entries()[0]?.level).toBe("warn");
  });
});

import { describe, expect, it } from "vitest";
import { LabEventBus, MAX_LAB_EVENT_SUBSCRIBERS } from "../src/server/events.js";

describe("LabEventBus", () => {
  it("bounds SSE-style subscribers and releases capacity on unsubscribe", () => {
    const bus = new LabEventBus();
    const unsubscribers = Array.from({ length: MAX_LAB_EVENT_SUBSCRIBERS }, () =>
      bus.onEvent(() => {}),
    );

    expect(unsubscribers.every((unsubscribe) => unsubscribe !== null)).toBe(true);
    expect(bus.onEvent(() => {})).toBeNull();

    unsubscribers[0]?.();

    expect(bus.onEvent(() => {})).toEqual(expect.any(Function));
  });
});

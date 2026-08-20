import { describe, expect, it } from "vitest";
import {
  LabEventBus,
  MAX_LAB_EVENT_SUBSCRIBERS,
  type LabEvent,
} from "../src/server/events.js";

describe("LabEventBus", () => {
  it("returns a snapshot of recent events", () => {
    const bus = new LabEventBus();
    bus.emit({ kind: "actor.up", actorId: "node_a", role: "node", label: "Node A", at: 1 });

    const snapshot = bus.getRecent();

    expect(bus.getRecent()).not.toBe(snapshot);
    expect(snapshot).toEqual(bus.getRecent());
  });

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

it("delivers once to a listener registered twice, and one unsubscribe removes it", () => {
  const bus = new LabEventBus();
  const seen: LabEvent[] = [];
  const listener = (event: LabEvent): void => {
    seen.push(event);
  };

  const first = bus.onEvent(listener);
  const second = bus.onEvent(listener);
  bus.emit({ kind: "hello", at: 1 });
  expect(seen).toHaveLength(1);

  first?.();
  bus.emit({ kind: "hello", at: 2 });
  expect(seen).toHaveLength(1);
  second?.();
});

it("does not skip a sibling when a listener unsubscribes during dispatch", () => {
  const bus = new LabEventBus();
  const seen: string[] = [];
  let removeFirst: (() => void) | null = null;

  removeFirst = bus.onEvent(() => {
    seen.push("first");
    removeFirst?.();
  });
  bus.onEvent(() => {
    seen.push("second");
  });

  bus.emit({ kind: "hello", at: 1 });

  expect(seen).toEqual(["first", "second"]);
});

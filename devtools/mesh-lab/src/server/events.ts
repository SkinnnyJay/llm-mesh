import { EventEmitter } from "node:events";
import type { LabEvent } from "../shared/lab-types.js";

/** A local Lab is diagnostic-only; do not let idle SSE tabs grow unbounded. */
export const MAX_LAB_EVENT_SUBSCRIBERS = 32;

export type {
  ActorRole,
  WireStage,
  LabEvent,
  LabPeerRef,
  LabActor,
  LabLink,
  Topology,
  WorkflowResult,
  WorkflowScenario,
  WorkflowSource,
} from "../shared/lab-types.js";
export { colorForId, previewText } from "../shared/lab-types.js";

export class LabEventBus {
  private readonly emitter = new EventEmitter();
  private readonly recent: LabEvent[] = [];
  private readonly maxRecent = 200;
  private readonly subscribers = new Set<(event: LabEvent) => void>();

  constructor() {
    this.emitter.setMaxListeners(MAX_LAB_EVENT_SUBSCRIBERS);
  }

  emit(event: LabEvent): void {
    this.recent.push(event);
    if (this.recent.length > this.maxRecent) {
      this.recent.splice(0, this.recent.length - this.maxRecent);
    }
    this.emitter.emit("event", event);
  }

  onEvent(listener: (event: LabEvent) => void): (() => void) | null {
    if (this.subscribers.size >= MAX_LAB_EVENT_SUBSCRIBERS) return null;
    this.subscribers.add(listener);
    this.emitter.on("event", listener);
    return () => {
      this.subscribers.delete(listener);
      this.emitter.off("event", listener);
    };
  }

  getRecent(): readonly LabEvent[] {
    return [...this.recent];
  }
}

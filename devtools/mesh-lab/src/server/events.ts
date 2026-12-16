import type { LabEvent } from "../shared/lab-types.js";

/** A local Lab is diagnostic-only; do not let idle SSE tabs grow unbounded. */
export const MAX_LAB_EVENT_SUBSCRIBERS = 32;

export type {
  ActorRole,
  ActorStatus,
  LabActor,
  LabClientActor,
  LabEvent,
  LabExecutor,
  LabInferenceActor,
  LabLink,
  LabNodeActor,
  LabPeerRef,
  LabTransport,
  ReportedExecutor,
  Topology,
  TrustProfile,
  WireStage,
  WorkflowResult,
  WorkflowScenario,
  WorkflowSource,
} from "../shared/lab-types.js";
export {
  colorForId,
  LAB_EXECUTORS,
  previewText,
  TRUST_PROFILES,
} from "../shared/lab-types.js";

export class LabEventBus {
  private readonly recent: LabEvent[] = [];
  private readonly maxRecent = 200;
  private readonly subscribers = new Set<(event: LabEvent) => void>();

  emit(event: LabEvent): void {
    this.recent.push(event);
    if (this.recent.length > this.maxRecent) {
      this.recent.splice(0, this.recent.length - this.maxRecent);
    }
    for (const listener of [...this.subscribers]) listener(event);
  }

  onEvent(listener: (event: LabEvent) => void): (() => void) | null {
    if (this.subscribers.size >= MAX_LAB_EVENT_SUBSCRIBERS) return null;
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  getRecent(): readonly LabEvent[] {
    return [...this.recent];
  }
}

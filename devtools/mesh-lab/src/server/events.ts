import type { LabEvent } from "../shared/lab-types.js";

/** A local Lab is diagnostic-only; do not let idle SSE tabs grow unbounded. */
export const MAX_LAB_EVENT_SUBSCRIBERS = 32;

export type {
  ActorRole,
  ActorStatus,
  LabExecutor,
  LabTransport,
  ReportedExecutor,
  TrustProfile,
  WireStage,
  LabEvent,
  LabPeerRef,
  LabActor,
  LabNodeActor,
  LabClientActor,
  LabInferenceActor,
  LabLink,
  Topology,
  WorkflowResult,
  WorkflowScenario,
  WorkflowSource,
} from "../shared/lab-types.js";
export {
  colorForId,
  previewText,
  LAB_EXECUTORS,
  TRUST_PROFILES,
} from "../shared/lab-types.js";

export class LabEventBus {
  private readonly recent: LabEvent[] = [];
  private readonly maxRecent = 200;
  /**
   * The one subscriber registry: it both enforces the cap and does the
   * delivering. Splitting those across a Set and an EventEmitter lets them
   * disagree — Set.add de-duplicates and emitter.on does not, so the same
   * listener registered twice survives one unsubscribe as a live writer the
   * cap cannot see.
   */
  private readonly subscribers = new Set<(event: LabEvent) => void>();

  emit(event: LabEvent): void {
    this.recent.push(event);
    if (this.recent.length > this.maxRecent) {
      this.recent.splice(0, this.recent.length - this.maxRecent);
    }
    // Snapshot: a listener may unsubscribe during dispatch (the SSE route does
    // exactly that when its socket closes).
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

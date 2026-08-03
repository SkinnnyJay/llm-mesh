import { EventEmitter } from "node:events";
import type { LabEvent } from "../shared/lab-types.js";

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

  emit(event: LabEvent): void {
    this.recent.push(event);
    if (this.recent.length > this.maxRecent) {
      this.recent.splice(0, this.recent.length - this.maxRecent);
    }
    this.emitter.emit("event", event);
  }

  onEvent(listener: (event: LabEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => {
      this.emitter.off("event", listener);
    };
  }

  getRecent(): readonly LabEvent[] {
    return this.recent;
  }
}

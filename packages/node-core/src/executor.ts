import type { RequestId } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/protocol";
import type { CheckpointRole } from "@mesh/protocol";

export interface ExecutorRequest {
  requestId: RequestId;
  prompt: string;
  /**
   * Earlier turns of this session, oldest first, excluding the current prompt.
   * A rehydrated node continues a conversation by re-sending this window to the
   * model — no executor state is migrated (ADR 0001 §5).
   */
  history?: readonly { role: CheckpointRole; text: string }[];
  signal?: AbortSignal;
}

export interface Executor {
  execute(request: ExecutorRequest): AsyncIterable<ExecutionEvent>;
}

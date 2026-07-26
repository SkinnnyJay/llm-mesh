import type { RequestId } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/protocol";

export interface ExecutorRequest {
  requestId: RequestId;
  prompt: string;
  signal?: AbortSignal;
}

export interface Executor {
  execute(request: ExecutorRequest): AsyncIterable<ExecutionEvent>;
}

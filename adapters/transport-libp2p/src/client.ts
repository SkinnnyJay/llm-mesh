/** Client half of the libp2p transport: one-shot requests and the execute stream. */
import type { Stream } from "@libp2p/interface";
import {
  err,
  MeshErrorCode,
  ok,
  publicError,
  type PublicMeshError,
  type Result,
} from "@mesh/domain";
import { PeerRefusedError } from "@mesh/protocol";
import type { CheckpointPushProof, SignedGrant } from "@mesh/protocol";
import type {
  Envelope,
  ExecutionEvent,
  NodeCapabilities,
  SessionCheckpoint,
} from "@mesh/protocol";
import type { Libp2pPeerTransport } from "./index.js";
import {
  CapabilitiesResponseSchema,
  CAPABILITIES_PROTOCOL,
  CheckpointGetResponseSchema,
  CheckpointRehydrateResponseSchema,
  CHECKPOINT_GET_PROTOCOL,
  CHECKPOINT_REHYDRATE_PROTOCOL,
  encodeLine,
  ExecuteResponseSchema,
  readLines,
} from "./wire.js";

export async function fetchCapabilitiesLibp2p(
  transport: Libp2pPeerTransport,
  address: string,
): Promise<NodeCapabilities> {
  const response = CapabilitiesResponseSchema.parse(
    await transport.request(address, CAPABILITIES_PROTOCOL, {}),
  );
  if ("error" in response) {
    throw new Error(
      `mesh libp2p transport: capabilities failed with ${response.error.code}`,
    );
  }
  return response.capabilities;
}

/**
 * Null when the peer has no checkpoint for the session (or exports none).
 * `token` is the shared secret a peer guarding its export expects.
 */
export async function fetchCheckpointLibp2p(
  transport: Libp2pPeerTransport,
  address: string,
  sessionId: string,
  options?: { token?: string },
): Promise<SessionCheckpoint | null> {
  const response = CheckpointGetResponseSchema.parse(
    await transport.request(address, CHECKPOINT_GET_PROTOCOL, {
      sessionId,
      ...(options?.token === undefined ? {} : { auth: options.token }),
    }),
  );
  if ("error" in response) {
    if (response.error.code === MeshErrorCode.NotFound) {
      return null;
    }
    throw new Error(
      `mesh libp2p transport: checkpoint fetch failed with ${response.error.code}`,
    );
  }
  return response.checkpoint;
}

export async function rehydrateCheckpointLibp2p(
  transport: Libp2pPeerTransport,
  address: string,
  checkpoint: SessionCheckpoint,
  proof?: CheckpointPushProof,
  grant?: SignedGrant,
): Promise<Result<void, PublicMeshError>> {
  const response = CheckpointRehydrateResponseSchema.parse(
    await transport.request(address, CHECKPOINT_REHYDRATE_PROTOCOL, {
      checkpoint,
      ...(proof === undefined ? {} : { proof }),
      ...(grant === undefined ? {} : { grant }),
    }),
  );
  return "error" in response ? err(response.error) : ok(undefined);
}

export async function* streamExecute(
  pending: Promise<Stream>,
  envelope: Envelope,
  options?: { resumeFromSequence?: number; signal?: AbortSignal },
): AsyncIterable<ExecutionEvent> {
  const stream = await pending;
  const onAbort = (): void => stream.abort(new Error("mesh libp2p transport: aborted"));
  if (options?.signal?.aborted === true) {
    onAbort();
    return;
  }
  options?.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    stream.send(
      encodeLine({
        envelope,
        ...(options?.resumeFromSequence === undefined
          ? {}
          : { resumeFromSequence: options.resumeFromSequence }),
      }),
    );
    if (stream.writableNeedsDrain) {
      await stream.onDrain();
    }

    for await (const line of readLines(stream)) {
      const frame = ExecuteResponseSchema.parse(JSON.parse(line));
      if ("error" in frame) {
        // Same distinction the HTTP transport draws: a peer that refuses is
        // routable-around, a peer that broke is not.
        throw new PeerRefusedError(
          publicError(frame.error.code as MeshErrorCode, frame.error.message),
        );
      }
      yield frame.event;
    }
    await stream.close();
  } finally {
    options?.signal?.removeEventListener("abort", onAbort);
    // Reached when the consumer stops iterating early: reset so the peer stops
    // executing instead of writing into a stream nobody reads.
    if (stream.status === "open") {
      stream.abort(new Error("mesh libp2p transport: stream abandoned"));
    }
  }
}

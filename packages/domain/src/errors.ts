export const MeshErrorCode = {
  ProtocolMismatch: "PROTOCOL_MISMATCH",
  Expired: "EXPIRED",
  Replay: "REPLAY",
  InvalidSignature: "INVALID_SIGNATURE",
  SchemaInvalid: "SCHEMA_INVALID",
  NotFound: "NOT_FOUND",
  PolicyDeny: "POLICY_DENY",
  ExecutorUnavailable: "EXECUTOR_UNAVAILABLE",
  Cancelled: "CANCELLED",
  Internal: "INTERNAL",
  Conflict: "CONFLICT",
  /** Subprocess executor hit an output-size or wall-clock bound. */
  ResourceExceeded: "RESOURCE_EXCEEDED",
} as const;

export type MeshErrorCode =
  (typeof MeshErrorCode)[keyof typeof MeshErrorCode];

export type PublicMeshError = {
  code: MeshErrorCode;
  message: string;
};

export function publicError(
  code: MeshErrorCode,
  message: string,
): PublicMeshError {
  return { code, message };
}

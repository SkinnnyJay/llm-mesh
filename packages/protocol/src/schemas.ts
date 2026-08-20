import { MeshErrorCode } from "@mesh/domain";
import { z } from "zod";

export const MESH_PROTOCOL = "mesh/1" as const;

export const ProtocolSchema = z.literal(MESH_PROTOCOL);

export const NonEmptyStringSchema = z.string().min(1).max(4096);

export const TimestampMsSchema = z.number().int().nonnegative();

export const SequenceSchema = z.number().int().nonnegative();

/** Hex signature length cap; checkpoint's wire budget is derived from it. */
export const MAX_SIGNATURE_HEX_CHARS = 8192;

export const SignatureSchema = z.string().min(1).max(MAX_SIGNATURE_HEX_CHARS);

export const MeshErrorCodeSchema = z.enum(
  Object.values(MeshErrorCode) as [MeshErrorCode, ...MeshErrorCode[]],
);

export const PublicMeshErrorSchema = z
  .object({
    code: MeshErrorCodeSchema,
    message: z.string().min(1).max(4096),
  })
  .strict();

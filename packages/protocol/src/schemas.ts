import { MeshErrorCode } from "@mesh/domain";
import { z } from "zod";

export const MESH_PROTOCOL = "mesh/1" as const;

export const ProtocolSchema = z.literal(MESH_PROTOCOL);

export const NonEmptyStringSchema = z.string().min(1).max(4096);

export const TimestampMsSchema = z.number().int().nonnegative();

export const SequenceSchema = z.number().int().nonnegative();

export const SignatureSchema = z.string().min(1).max(8192);

export const MeshErrorCodeSchema = z.enum(
  Object.values(MeshErrorCode) as [MeshErrorCode, ...MeshErrorCode[]],
);

export const PublicMeshErrorSchema = z
  .object({
    code: MeshErrorCodeSchema,
    message: z.string().min(1).max(4096),
  })
  .strict();

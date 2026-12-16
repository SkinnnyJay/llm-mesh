import { HttpStatus } from "@mesh/domain";
import { z } from "zod";
import { LAB_EXECUTORS, TRUST_PROFILES } from "./events.js";

const MAX_LAB_MESSAGE_CHARS = 8_192;

const MAX_ACTOR_ID_CHARS = 64;
export const ActorId = z
  .string()
  .min(1)
  .max(MAX_ACTOR_ID_CHARS)
  .regex(/^[A-Za-z0-9_-]+$/);

const ActorParams = z.object({ id: ActorId }).strict();

export function actorIdOf(
  request: { params: unknown },
  reply: { code(status: number): { send(body: unknown): unknown } },
): string | null {
  const parsed = ActorParams.safeParse(request.params);
  if (parsed.success) return parsed.data.id;
  reply.code(HttpStatus.BadRequest).send({ error: "invalid actor id" });
  return null;
}

export const CreateNodeBody = z
  .object({
    label: z.string().min(1).optional(),
    trustProfile: z.enum(TRUST_PROFILES).optional(),
    executor: z.enum(LAB_EXECUTORS).optional(),
    peerIds: z.array(ActorId).optional(),
  })
  .strict();

export const CreateClientBody = z
  .object({
    gatewayId: ActorId.optional(),
    label: z.string().min(1).optional(),
  })
  .strict();

export const ChatBody = z
  .object({
    message: z.string().min(1).max(MAX_LAB_MESSAGE_CHARS),
  })
  .strict();

export const WorkflowBody = z
  .object({
    source: z.enum(["jira", "slack"]),
    sensitivity: z.enum(["private", "public"]),
    message: z.string().min(1).max(MAX_LAB_MESSAGE_CHARS),
  })
  .strict();

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

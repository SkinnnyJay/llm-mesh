import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { asRequestId, asSessionId } from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type DataPolicy,
  type Envelope,
  effectiveDataPolicy,
  type SignableEnvelope,
  type SignedGrant,
  SignedGrantSchema,
} from "@mesh/protocol";

const EXPIRES_IN_MS = 60_000;

export async function readGrantFile(grantPath: string): Promise<SignedGrant> {
  let raw: string;
  try {
    raw = await readFile(grantPath, "utf8");
  } catch {
    throw new Error(`mesh-client: cannot read grant file at ${grantPath}`);
  }
  let parsed: ReturnType<typeof SignedGrantSchema.safeParse>;
  try {
    parsed = SignedGrantSchema.safeParse(JSON.parse(raw));
  } catch {
    throw new Error(`mesh-client: ${grantPath} is not valid JSON`);
  }
  if (!parsed.success) {
    throw new Error(`mesh-client: ${grantPath} is not a valid grant`);
  }
  return parsed.data;
}

export async function signChatEnvelope(
  identity: IdentityProvider,
  prompt: string,
  sessionId: string | undefined,
  isPrivate: boolean,
  grant: SignedGrant | undefined,
): Promise<Envelope> {
  // Secret-like prompts are signed as private so policyDigest matches placement.
  const policy: DataPolicy = effectiveDataPolicy(
    isPrivate ? { localOnly: false, sensitivity: "private" } : { localOnly: false },
    prompt,
  );
  const issuedAtMs = Date.now();
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: `msg_${randomUUID()}`,
    sender: await identity.getNodeId(),
    senderPublicKey: bytesToHex(await identity.getPublicKey()),
    payloadType: "chat",
    issuedAtMs,
    expiresAtMs: issuedAtMs + EXPIRES_IN_MS,
    nonce: randomUUID(),
    sessionId: asSessionId(sessionId ?? `session_${randomUUID()}`),
    requestId: asRequestId(`req_${randomUUID()}`),
    policyDigest: await computePolicyDigest(policy),
    ...(grant === undefined ? {} : { grant }),
    payload: { prompt, policy },
  };
  const signature = await identity.sign(canonicalBytes(unsigned));

  return { ...unsigned, signature: bytesToHex(signature) };
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

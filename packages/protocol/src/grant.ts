import { MS_PER_DAY } from "@mesh/domain";
import { z } from "zod";
import { canonicalBytes } from "./canonical.js";
import { MAX_ADVERTISED_EXECUTORS, MAX_EXECUTOR_NAME_CHARS } from "./limits.js";
import {
  ProtocolSchema,
  PublicKeyHexSchema,
  SignatureHexSchema,
  TimestampMsSchema,
} from "./schemas.js";

/**
 * The longest a verifier will honour a grant, whatever a root signed. Expiry is
 * the only fleet-wide revocation this design has (ADR 0014), so a mis-scripted
 * issuer must not be able to mint one that outlives any plausible response to a
 * compromise. Checked at admission, not just where grants are made: the issuing
 * CLI is not the security boundary.
 */
const MAX_GRANT_TTL_DAYS = 30;
export const MAX_GRANT_TTL_MS = MAX_GRANT_TTL_DAYS * MS_PER_DAY;

/** How far ahead of this node's clock a grant may claim to have been issued. */
export const GRANT_CLOCK_SKEW_MS = 60_000;

/**
 * Which executor kinds a principal may reach. `"*"` is accepted and means
 * *any kind this node advertises that is not tool-executing* — a tool-executing
 * executor must be named literally, so a wildcard written today cannot admit an
 * executor with shell access added tomorrow.
 */
export const GRANT_EXECUTOR_WILDCARD = "*";

/**
 * How much of a grant's life must remain before a node stops warning about it.
 * Expiry is the only fleet-wide revocation (ADR 0014), so a lapse has to be
 * visible while there is still time to reissue — a seven-day default is only
 * survivable if it does not end as a surprise.
 */
export const GRANT_EXPIRY_WARN_FRACTION = 0.2;

/** True when `grant` is inside its final {@link GRANT_EXPIRY_WARN_FRACTION}. */
export function grantIsExpiring(
  grant: { issuedAtMs: number; expiresAtMs: number },
  now: number,
): boolean {
  const lifetime = grant.expiresAtMs - grant.issuedAtMs;
  if (lifetime <= 0) return false;
  return grant.expiresAtMs - now <= lifetime * GRANT_EXPIRY_WARN_FRACTION;
}

export const GrantScopesSchema = z
  .object({
    /**
     * Executor kinds this principal may reach. An array although a node runs
     * exactly one executor: a grant is written once and presented to every
     * node in a fleet, which need not all run the same one. So the array is
     * the set a principal is allowed *across* the mesh, and any given node
     * matches at most one element of it.
     */
    executors: z
      .array(z.string().min(1).max(MAX_EXECUTOR_NAME_CHARS))
      .min(1)
      .max(MAX_ADVERTISED_EXECUTORS),
    /**
     * Whether this principal may hand a node session state, as distinct from
     * running work on it. Read where an operator has demanded a push proof
     * (ADR 0017): the proof shows the pusher holds the key this grant names,
     * which is what stops the grant being a bearer token on a route reachable
     * without authentication.
     */
    checkpointPush: z.boolean(),
  })
  .strict();

// No `.default()` in signed schemas: admission verifies the parse output, so a
// defaulted field changes the signed bytes (ADR 0014).
const GrantFields = {
  protocol: ProtocolSchema,
  type: z.literal("grant"),
  subjectPublicKey: PublicKeyHexSchema,
  scopes: GrantScopesSchema,
  issuerPublicKey: PublicKeyHexSchema,
  issuedAtMs: TimestampMsSchema,
  expiresAtMs: TimestampMsSchema,
};

function livesForwards<T extends { issuedAtMs: number; expiresAtMs: number }>(grant: T): boolean {
  return grant.expiresAtMs > grant.issuedAtMs;
}

export const SignableGrantSchema = z
  .object(GrantFields)
  .strict()
  .refine(livesForwards, "expiresAtMs must be after issuedAtMs");

export const SignedGrantSchema = z
  .object({ ...GrantFields, signature: SignatureHexSchema })
  .strict()
  .refine(livesForwards, "expiresAtMs must be after issuedAtMs");

export type GrantScopes = z.infer<typeof GrantScopesSchema>;
export type SignableGrant = z.infer<typeof SignableGrantSchema>;
export type SignedGrant = z.infer<typeof SignedGrantSchema>;

export function buildSignableGrant(grant: SignedGrant): SignableGrant {
  const { signature: _signature, ...signable } = grant;
  return signable;
}

export function canonicalGrantBytes(grant: SignableGrant): Uint8Array {
  return canonicalBytes(grant);
}

/**
 * Whether `scopes` admit `executorKind` on a node that knows whether that kind
 * can invoke tools. The wildcard deliberately fails closed: it is resolved
 * against what the *node* reports about the executor, not against what the
 * grant's author could guess when they signed it.
 *
 * One kind is checked, not the set: a node runs a single executor, so the
 * question is only ever whether *this* node's executor is in the grant.
 */
export function scopesAdmitExecutor(
  scopes: GrantScopes,
  executorKind: string,
  toolExecuting: boolean,
): boolean {
  if (scopes.executors.includes(executorKind)) return true;
  return !toolExecuting && scopes.executors.includes(GRANT_EXECUTOR_WILDCARD);
}

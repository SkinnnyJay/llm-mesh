/** Minting fleet capability grants offline. See ADR 0014. */
import { loadOrCreateIdentity } from "@mesh/identity";
import {
  MAX_GRANT_TTL_MS,
  canonicalGrantBytes,
  type SignableGrant,
  type SignedGrant,
} from "@mesh/protocol";

/**
 * A week. Long enough that re-issuing is a weekly cron rather than a treadmill
 * nothing automates, which is what makes expiry-only revocation survivable —
 * and why a local `--deny-sender` is the immediate cutoff instead.
 */
export const DEFAULT_GRANT_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * `--ttl-seconds` beats `MESH_GRANT_TTL_SECONDS` beats the default. Seconds
 * rather than a duration string to match `cliAgentTimeoutSeconds` and
 * `relayDurationLimitMs`; a value that is not a positive integer is an error
 * rather than a silent fall back to the default, because quietly issuing a
 * week-long grant when someone asked for an hour is the wrong kind of helpful.
 */
export function resolveGrantTtlSeconds(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = flag ?? env.MESH_GRANT_TTL_SECONDS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_GRANT_TTL_SECONDS;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < 1) {
    throw new Error(
      `grant ttl must be a positive integer number of seconds; got "${raw}"`,
    );
  }
  return seconds;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** Prints the public key an operator puts in every node's `--grant-root`. */
export async function grantRoot(rootKeyPath: string): Promise<string> {
  const root = await loadOrCreateIdentity(rootKeyPath);
  return hex(await root.getPublicKey());
}

export interface IssueGrantOptions {
  rootKeyPath: string;
  /** The principal's 64-hex Ed25519 public key, not its node id (ADR 0014). */
  subjectPublicKey: string;
  executors: readonly string[];
  ttlSeconds: number;
  checkpointPush?: boolean;
  now?: number;
}

export async function issueGrant(
  options: IssueGrantOptions,
): Promise<SignedGrant> {
  if (!/^[0-9a-f]{64}$/.test(options.subjectPublicKey)) {
    throw new Error(
      "--subject must be 64 lowercase hex chars (an Ed25519 public key)",
    );
  }
  if (options.executors.length === 0) {
    throw new Error("--executors must name at least one executor kind");
  }
  if (!Number.isInteger(options.ttlSeconds) || options.ttlSeconds < 1) {
    throw new Error("--ttl-seconds must be a positive integer");
  }
  // The verifier enforces this bound too. Refusing here as well means an
  // operator finds out when they mint the grant, not when a node rejects it.
  if (options.ttlSeconds * 1_000 > MAX_GRANT_TTL_MS) {
    throw new Error(
      `--ttl-seconds must not exceed ${MAX_GRANT_TTL_MS / 1_000} (${MAX_GRANT_TTL_MS / 86_400_000} days)`,
    );
  }

  const root = await loadOrCreateIdentity(options.rootKeyPath);
  const issuedAtMs = options.now ?? Date.now();
  const signable: SignableGrant = {
    protocol: "mesh/1",
    type: "grant",
    subjectPublicKey: options.subjectPublicKey,
    scopes: {
      executors: [...options.executors],
      checkpointPush: options.checkpointPush ?? false,
    },
    issuerPublicKey: hex(await root.getPublicKey()),
    issuedAtMs,
    expiresAtMs: issuedAtMs + options.ttlSeconds * 1_000,
  };

  return {
    ...signable,
    signature: hex(await root.sign(canonicalGrantBytes(signable))),
  };
}

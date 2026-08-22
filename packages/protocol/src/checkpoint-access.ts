/**
 * Who may pull a session's signed checkpoint off a node. A checkpoint carries
 * the transcript, so an export route reachable beyond loopback hands the
 * conversation to anyone who can guess a session id.
 *
 * The operator layer resolves the policy from how far the node can be reached
 * and its flags; every transport enforces the same decision. An absent policy
 * fails shut.
 */
export type CheckpointExportPolicy =
  | { mode: "open" }
  | { mode: "token"; token: string }
  | { mode: "closed" };

export type CheckpointExportDecision = "allow" | "unauthorized" | "closed";

/**
 * `presented` is the secret the caller supplied (bearer token over HTTP, auth
 * field over libp2p), or undefined when it supplied none.
 */
export function decideCheckpointExport(
  policy: CheckpointExportPolicy | undefined,
  presented: string | undefined,
): CheckpointExportDecision {
  // No policy means a caller wired a transport without one. Treating that as
  // "open" hands the transcript to whoever asks, which is the failure the
  // route exists to prevent, so an absent policy is the shut one.
  if (policy === undefined || policy.mode === "closed") {
    return "closed";
  }
  if (policy.mode === "open") {
    return "allow";
  }
  return presented !== undefined && secretsMatch(policy.token, presented)
    ? "allow"
    : "unauthorized";
}

/** `Bearer <token>` → `<token>`. Anything else yields undefined. */
export function parseBearerToken(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const match = /^Bearer[ ]+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

/** Constant time over equal-length secrets; length itself is not a secret. */
function secretsMatch(expected: string, presented: string): boolean {
  if (expected.length !== presented.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ presented.charCodeAt(index);
  }
  return difference === 0;
}

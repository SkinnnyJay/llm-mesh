import type { DataPolicy } from "./chat.js";

/**
 * Heuristic check: does this prompt contain patterns that look like secrets?
 * Used to upgrade effective placement sensitivity to "private" so secret-like
 * content never reaches a public peer, even if the client omitted --private.
 * This is a seatbelt, not a DLP product — prefer signing sensitivity: "private".
 */
export function looksLikeSecretPrompt(prompt: string): boolean {
  return (
    /sk-[a-zA-Z0-9]{20,}/.test(prompt) ||
    /api[_-]?key\s*[:=]\s*\S+/i.test(prompt) ||
    /Bearer\s+[A-Za-z0-9\-._~+/]+=*/.test(prompt) ||
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(prompt)
  );
}

/**
 * Returns the policy that placement and hand-over must honor for this prompt.
 * Secret-like prompts are treated as private even when the signed policy said
 * normal — callers that can re-sign should persist this upgrade into the wire
 * policy so `policyDigest` matches what placement enforced.
 */
export function effectiveDataPolicy(
  policy: DataPolicy,
  prompt: string,
): DataPolicy {
  if (policy.sensitivity === "private") return policy;
  if (looksLikeSecretPrompt(prompt)) {
    return { ...policy, sensitivity: "private" };
  }
  return policy;
}

/** True when any user turn in the transcript looks secret-like. */
export function transcriptContainsSecretLike(
  messages: readonly { role: string; text: string }[],
): boolean {
  return messages.some(
    (message) => message.role === "user" && looksLikeSecretPrompt(message.text),
  );
}

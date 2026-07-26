/**
 * Heuristic check: does this prompt contain patterns that look like secrets?
 * Used to upgrade effective placement sensitivity to "private" so secret-like
 * content never reaches a public peer, even if the client omitted --private.
 * This is a local deny/upgrade at the edge; the wire policy is not rewritten.
 */
export function looksLikeSecretPrompt(prompt: string): boolean {
  return (
    /sk-[a-zA-Z0-9]{20,}/.test(prompt) ||
    /api[_-]?key\s*[:=]\s*\S+/i.test(prompt) ||
    /Bearer\s+[A-Za-z0-9\-._~+/]+=*/.test(prompt) ||
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(prompt)
  );
}

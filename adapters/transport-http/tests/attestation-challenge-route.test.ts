import { createSoftwareAttestationProvider } from "@mesh/attest";
import { createWebCryptoIdentity } from "@mesh/identity";
import { AttestationEvidenceSchema } from "@mesh/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";
import { createHttpPeerTransport } from "../src/index.js";

const openTransports: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (openTransports.length > 0) {
    await defined(openTransports.pop()).close();
  }
});

async function listen(opts: Parameters<typeof createHttpPeerTransport>[0] = {}): Promise<string> {
  const transport = createHttpPeerTransport(opts);
  openTransports.push(transport);
  const { baseUrl } = await transport.listen(async function* () {});
  return baseUrl;
}

async function makeAttestation() {
  const identity = await createWebCryptoIdentity();
  return createSoftwareAttestationProvider({ identity });
}

describe("POST /v1/attestation", () => {
  it("returns challenge-bound evidence when issueAttestation is configured", async () => {
    const attestation = await makeAttestation();
    const baseUrl = await listen({
      issueAttestation: (challenge) => attestation.issue({ challenge }),
    });

    const response = await fetch(`${baseUrl}/v1/attestation`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge: "test-nonce-123" }),
    });

    expect(response.status).toBe(200);
    const evidence = AttestationEvidenceSchema.parse(await response.json());
    expect(evidence.challenge).toBe("test-nonce-123");
    expect(evidence.kind).toBe("software");
    await expect(
      attestation.verify(evidence, { expectedChallenge: "test-nonce-123" }),
    ).resolves.toBe(true);
  });

  it("returns 400 when challenge is missing", async () => {
    const attestation = await makeAttestation();
    const baseUrl = await listen({
      issueAttestation: (challenge) => attestation.issue({ challenge }),
    });

    const response = await fetch(`${baseUrl}/v1/attestation`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(400);
    await response.body?.cancel();
  });

  it("returns 400 when challenge exceeds 256 chars", async () => {
    const attestation = await makeAttestation();
    const baseUrl = await listen({
      issueAttestation: (challenge) => attestation.issue({ challenge }),
    });

    const response = await fetch(`${baseUrl}/v1/attestation`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge: "x".repeat(257) }),
    });

    expect(response.status).toBe(400);
    await response.body?.cancel();
  });

  it("returns 404 when issueAttestation is not configured", async () => {
    const baseUrl = await listen({});

    const response = await fetch(`${baseUrl}/v1/attestation`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge: "anything" }),
    });

    expect(response.status).toBe(404);
    await response.body?.cancel();
  });

  it("GET /v1/attestation still returns advisory evidence without challenge", async () => {
    const attestation = await makeAttestation();
    const baseUrl = await listen({
      getAttestation: () => attestation.issue(),
    });

    const response = await fetch(`${baseUrl}/v1/attestation`);

    expect(response.status).toBe(200);
    const evidence = AttestationEvidenceSchema.parse(await response.json());
    expect(evidence.challenge).toBeUndefined();
    expect(evidence.kind).toBe("software");
  });
});

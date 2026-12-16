import { issueNodeProfile, verifyNodeProfile } from "@mesh/attest";
import { createIdentityFromSeed } from "@mesh/identity";
import { SignedNodeProfileSchema } from "@mesh/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";
import { createHttpPeerTransport, type HttpPeerTransportOptions } from "../src/index.js";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 7);

const openTransports: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (openTransports.length > 0) {
    await defined(openTransports.pop()).close();
  }
});

async function listen(options: HttpPeerTransportOptions): Promise<string> {
  const transport = createHttpPeerTransport(options);
  openTransports.push(transport);
  const { baseUrl } = await transport.listen(async function* () {});
  return baseUrl;
}

describe("GET /v1/profile", () => {
  it("serves a profile a stranger can parse and verify", async () => {
    const identity = await createIdentityFromSeed(NODE_SEED);
    const baseUrl = await listen({
      getProfile: () =>
        issueNodeProfile({
          identity,
          trustProfile: "public",
          executors: ["ollama"],
          models: ["llama3.2"],
        }),
    });

    const response = await fetch(`${baseUrl}/v1/profile`);

    expect(response.status).toBe(200);
    const profile = SignedNodeProfileSchema.parse(await response.json());
    expect(profile.nodeId).toBe(await identity.getNodeId());
    expect(profile.executors).toEqual(["ollama"]);
    await expect(verifyNodeProfile(profile)).resolves.toMatchObject({ ok: true });
  });

  it("returns 404 when no getProfile hook is configured", async () => {
    const baseUrl = await listen({});

    const response = await fetch(`${baseUrl}/v1/profile`);

    expect(response.status).toBe(404);
    await response.body?.cancel();
  });
});

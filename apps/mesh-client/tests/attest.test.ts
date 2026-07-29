import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSoftwareAttestationProvider } from "@mesh/attest";
import { createWebCryptoIdentity } from "@mesh/identity";
import type { AttestationEvidence } from "@mesh/protocol";
import { startNode, type RunningNode } from "mesh-node";
import { afterEach, describe, expect, it } from "vitest";
import {
  fetchAndVerifyAttestation,
  formatAttestation,
} from "../src/attest.js";

let running: RunningNode | null = null;
let dataDir: string | null = null;
let stub: Server | null = null;

afterEach(async () => {
  await running?.stop();
  running = null;
  if (dataDir !== null) {
    await rm(dataDir, { recursive: true, force: true });
    dataDir = null;
  }
  if (stub !== null) {
    await new Promise<void>((resolve) => stub!.close(() => resolve()));
    stub = null;
  }
});

async function startTestNode(): Promise<RunningNode> {
  dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-attest-${randomBytes(4).toString("hex")}-`),
  );
  running = await startNode({ port: 0, dataDir });
  return running;
}

async function startStub(
  handler: (method: string, body: unknown) => unknown,
): Promise<string> {
  stub = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      let body: unknown = undefined;
      if (chunks.length > 0) {
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          response.writeHead(400);
          response.end();
          return;
        }
      }
      const result = handler(request.method ?? "GET", body);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
    });
  });
  const port = await new Promise<number>((resolve) => {
    stub!.listen(0, "127.0.0.1", () => {
      const address = stub!.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
  return `http://127.0.0.1:${port}`;
}

describe("fetchAndVerifyAttestation", () => {
  it(
    "POST challenge–response against a running node verifies",
    async () => {
      const node = await startTestNode();
      const challenge = "client-nonce-abc";

      const evidence = await fetchAndVerifyAttestation(node.baseUrl, {
        challenge,
        expectedNodeId: node.nodeId,
      });

      expect(evidence.nodeId).toBe(node.nodeId);
      expect(evidence.kind).toBe("software");
      expect(evidence.challenge).toBe(challenge);
    },
    30_000,
  );

  it(
    "advisory GET path verifies without challenge binding",
    async () => {
      const node = await startTestNode();

      const evidence = await fetchAndVerifyAttestation(node.baseUrl, {
        advisory: true,
        expectedNodeId: node.nodeId,
      });

      expect(evidence.nodeId).toBe(node.nodeId);
      expect(evidence.challenge).toBeUndefined();
    },
    30_000,
  );

  it(
    "tolerates a trailing slash on the url",
    async () => {
      const node = await startTestNode();

      await expect(
        fetchAndVerifyAttestation(`${node.baseUrl}/`, { challenge: "slash" }),
      ).resolves.toMatchObject({ nodeId: node.nodeId, challenge: "slash" });
    },
    30_000,
  );

  it("refuses evidence that does not bind the expected challenge", async () => {
    const identity = await createWebCryptoIdentity();
    const provider = createSoftwareAttestationProvider({ identity });
    const evidence = await provider.issue({ challenge: "other-nonce" });
    const url = await startStub(() => evidence);

    await expect(
      fetchAndVerifyAttestation(url, { challenge: "my-nonce" }),
    ).rejects.toThrow(/rejected/);
  });

  it("refuses tampered claims", async () => {
    const identity = await createWebCryptoIdentity();
    const provider = createSoftwareAttestationProvider({ identity });
    const evidence = await provider.issue({ challenge: "tamper" });
    const url = await startStub(() => ({
      ...evidence,
      claims: { ...evidence.claims, platform: "hostile-os" },
    }));

    await expect(
      fetchAndVerifyAttestation(url, { challenge: "tamper" }),
    ).rejects.toThrow(/rejected/);
  });

  it(
    "refuses evidence that fails the nodeId pin",
    async () => {
      const node = await startTestNode();

      await expect(
        fetchAndVerifyAttestation(node.baseUrl, {
          challenge: "pin",
          expectedNodeId: "node_not_this_one",
        }),
      ).rejects.toThrow(/nodeId/);
    },
    30_000,
  );

  it(
    "rejects when no node is listening",
    async () => {
      const node = await startTestNode();
      const deadUrl = node.baseUrl;
      await node.stop();
      running = null;

      await expect(
        fetchAndVerifyAttestation(deadUrl, { challenge: "dead" }),
      ).rejects.toThrow();
    },
    30_000,
  );
});

describe("formatAttestation", () => {
  it("labels software claims as self-declared and notes challenge binding", async () => {
    const identity = await createWebCryptoIdentity();
    const evidence: AttestationEvidence =
      await createSoftwareAttestationProvider({ identity }).issue({
        challenge: "fmt",
      });

    const summary = formatAttestation(evidence);

    expect(summary).toContain("kind:        software (self-declared claims)");
    expect(summary).toContain("challenge:   bound");
    expect(summary).toContain("signature:   verified");
  });
});

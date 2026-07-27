/**
 * M6c gate — a node publishes a signed profile that anyone can check:
 *
 * P1: a running node serves a profile the client verifies end to end
 * P2: a tampered profile is refused, so the answer is "no", not a warning
 * P3: the profile matches what the same node advertises at /v1/capabilities
 * P4: an operator can read the node id off the profile without a peer id leak
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MeshErrorCode } from "@mesh/domain";
import { verifyNodeProfile } from "@mesh/attest";
import { SignedNodeProfileSchema } from "@mesh/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { fetchNodeProfile } from "../../apps/mesh-client/src/profile.js";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()!.stop();
  }
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

async function start(
  options: Partial<Parameters<typeof startNode>[0]> = {},
): Promise<RunningNode> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-m6c-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  const node = await startNode({ port: 0, dataDir, ...options });
  running.push(node);
  return node;
}

describe("M6c gate — signed public node profiles", () => {
  it("P1: a client fetches and verifies a running node's profile", async () => {
    const node = await start();

    const profile = await fetchNodeProfile(node.baseUrl);

    expect(profile.nodeId).toBe(node.nodeId);
    expect(profile.protocol).toBe("mesh/1");
    expect(profile.trustProfile).toBe("owned");
    expect(profile.executors).toEqual(["fake"]);
    expect(profile.expiresAtMs).toBeGreaterThan(Date.now());
  });

  it("P2: a tampered profile fails verification", async () => {
    const node = await start();

    const served = SignedNodeProfileSchema.parse(
      await (await fetch(`${node.baseUrl}/v1/profile`)).json(),
    );

    await expect(verifyNodeProfile(served)).resolves.toMatchObject({ ok: true });
    await expect(
      verifyNodeProfile({ ...served, trustProfile: "public" }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: MeshErrorCode.InvalidSignature },
    });
  });

  it("P3: the profile agrees with the node's own capabilities", async () => {
    const node = await start({ executor: "ollama", model: "llama3.2" });

    const profile = await fetchNodeProfile(node.baseUrl);
    const capabilities = (await (
      await fetch(`${node.baseUrl}/v1/capabilities`)
    ).json()) as { nodeId: string; executors: string[]; trustProfile: string };

    expect(profile.nodeId).toBe(capabilities.nodeId);
    expect(profile.executors).toEqual(capabilities.executors);
    expect(profile.trustProfile).toBe(capabilities.trustProfile);
    expect(profile.models).toEqual(["llama3.2"]);
  });

  // The HTTP profile is for operators and clients; it must not force a node to
  // publish its libp2p peer id or any dial address.
  it("P4: the profile leaks no peer id or transport address", async () => {
    const node = await start({ transport: "both" });

    const raw = (await (await fetch(`${node.baseUrl}/v1/profile`)).json()) as Record<
      string,
      unknown
    >;

    expect(Object.keys(raw)).not.toContain("peerId");
    expect(JSON.stringify(raw)).not.toContain(node.baseUrl);
    expect(node.libp2pUrl).toBeDefined();
    expect(JSON.stringify(raw)).not.toContain(node.libp2pUrl!);
  });
});

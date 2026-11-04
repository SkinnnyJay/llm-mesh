/**
 * A node adopting a checkpoint remembers the issuer's consumed message ids,
 * each until the expiry the checkpoint names. Replay memory never shortens an
 * entry, so an expiry past what any admissible envelope can have (ADR 0024)
 * would hold its row, and block its message id, for as long as it says.
 */
import { createIdentityFromSeed } from "@mesh/identity";
import {
  computePolicyDigest,
  ENVELOPE_CLOCK_SKEW_MS,
  MAX_ENVELOPE_LIFETIME_MS,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  signCheckpoint,
  type Executor,
  type ReplayMemory,
} from "../src/index.js";

const NOW = 1_000_000;
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const noopExecutor: Executor = {
  async *execute() {
    throw new Error("not used");
  },
};

describe("adopting a checkpoint's consumed messages", () => {
  it("never remembers one past the longest an envelope can live", async () => {
    const remembered: number[] = [];
    const inner = createMemoryReplayMemory();
    const replayMemory: ReplayMemory = {
      has: (...args) => inner.has(...args),
      remember: (sender, messageId, expiresAtMs, now) => {
        remembered.push(expiresAtMs);
        return inner.remember(sender, messageId, expiresAtMs, now);
      },
    };
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 1)),
      executor: noopExecutor,
      replayMemory,
      sessionStore: createMemorySessionStore(),
      clock: () => NOW,
    });
    const issuer = await createIdentityFromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 51));
    const checkpoint = await signCheckpoint(issuer, {
      protocol: "mesh/1",
      sessionId: "session_adopt",
      version: 1,
      policyDigest: await computePolicyDigest({ localOnly: false }),
      updatedAtMs: NOW,
      issuerNodeId: await issuer.getNodeId(),
      issuerPublicKey: hex(await issuer.getPublicKey()),
      recentMessages: [{ role: "assistant", text: "hi" }],
      consumedMessages: [
        { sender: await issuer.getNodeId(), messageId: "msg_forever", expiresAtMs: Date.UTC(2099, 0, 1) },
        { sender: await issuer.getNodeId(), messageId: "msg_soon", expiresAtMs: NOW + 5_000 },
      ],
    });

    await expect(node.rehydrateCheckpoint(checkpoint)).resolves.toMatchObject({ ok: true });

    expect(remembered).toEqual([NOW + ENVELOPE_CLOCK_SKEW_MS + MAX_ENVELOPE_LIFETIME_MS, NOW + 5_000]);
  });
});

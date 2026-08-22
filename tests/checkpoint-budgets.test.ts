import { describe, expect, it } from "vitest";
import {
  MAX_CHECKPOINT_BYTES,
  MAX_SIGNABLE_CHECKPOINT_BYTES,
} from "@mesh/protocol";
import {
  MAX_SESSION_HISTORY_BYTES,
  MAX_SESSION_HISTORY_MESSAGES,
} from "../packages/node-core/src/types.js";
import { MAX_CONTROL_PLANE_RESPONSE_BYTES } from "../adapters/transport-http/src/client.js";

/**
 * Four byte budgets, set in three packages that do not import each other, have
 * to nest for a checkpoint to survive the trip:
 *
 *   session history  <  signable budget  <=  wire budget  <=  transport read cap
 *
 * Nothing links them. The nesting is what makes the shrink loop in
 * `session-checkpoints.ts` sufficient: it drops consumedMessages until the
 * checkpoint fits, then calls `SignableCheckpointSchema.parse`, which THROWS.
 * If the history cap ever exceeds the signable budget, no amount of dropping
 * consumed ids can rescue it, and checkpointing starts failing at runtime on
 * long sessions only — the sessions where failover matters most.
 *
 * These are ordering assertions, not value assertions: raise any one of them
 * freely, as long as the ladder still holds.
 */
describe("checkpoint byte budgets", () => {
  it("leaves the transcript room to fit inside a signable checkpoint", () => {
    // The gap absorbs consumedMessages plus the fixed fields (ids, keys,
    // signature). Without headroom the shrink loop has nothing left to give.
    expect(MAX_SESSION_HISTORY_BYTES).toBeLessThan(MAX_SIGNABLE_CHECKPOINT_BYTES);
  });

  it("keeps the signable budget inside the wire budget", () => {
    // The signature is the difference; a signed checkpoint must still fit.
    expect(MAX_SIGNABLE_CHECKPOINT_BYTES).toBeLessThanOrEqual(MAX_CHECKPOINT_BYTES);
  });

  it("keeps a wire-legal checkpoint inside what a peer will read back", () => {
    // A checkpoint this node is willing to sign must be one a peer is willing
    // to receive, or failover fails at the fetch instead of at the source.
    expect(MAX_CHECKPOINT_BYTES).toBeLessThanOrEqual(MAX_CONTROL_PLANE_RESPONSE_BYTES);
  });

  it("bounds the transcript by count as well as bytes", () => {
    // Byte-only trimming lets a thousand tiny turns through; count-only lets
    // one enormous turn through. Both caps are load-bearing.
    expect(MAX_SESSION_HISTORY_MESSAGES).toBeGreaterThan(0);
    expect(MAX_SESSION_HISTORY_BYTES).toBeGreaterThan(0);
  });
});

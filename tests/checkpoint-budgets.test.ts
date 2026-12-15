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

describe("checkpoint byte budgets", () => {
  it("leaves the transcript room to fit inside a signable checkpoint", () => {
    expect(MAX_SESSION_HISTORY_BYTES).toBeLessThan(MAX_SIGNABLE_CHECKPOINT_BYTES);
  });

  it("keeps the signable budget inside the wire budget", () => {
    expect(MAX_SIGNABLE_CHECKPOINT_BYTES).toBeLessThanOrEqual(MAX_CHECKPOINT_BYTES);
  });

  it("keeps a wire-legal checkpoint inside what a peer will read back", () => {
    expect(MAX_CHECKPOINT_BYTES).toBeLessThanOrEqual(MAX_CONTROL_PLANE_RESPONSE_BYTES);
  });

  it("bounds the transcript by count as well as bytes", () => {
    expect(MAX_SESSION_HISTORY_MESSAGES).toBeGreaterThan(0);
    expect(MAX_SESSION_HISTORY_BYTES).toBeGreaterThan(0);
  });
});

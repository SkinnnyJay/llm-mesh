import { MeshErrorCode, asSessionId } from "@mesh/domain";
import { describe, expect, it } from "vitest";
import { createMemorySessionStore } from "../src/index.js";

describe("createMemorySessionStore", () => {
  it("round-trips a stored session record", async () => {
    const store = createMemorySessionStore();
    const record = {
      sessionId: asSessionId("session_1"),
      version: 1,
      policyDigest: "policy_digest",
      recentMessages: [
        { role: "user" as const, text: "hello" },
        { role: "assistant" as const, text: "world" },
      ],
      updatedAtMs: 123,
    };

    await expect(store.put(record)).resolves.toEqual({ ok: true, value: undefined });
    await expect(store.get(record.sessionId)).resolves.toEqual(record);
  });

  it("returns a conflict error when the expected version mismatches", async () => {
    const store = createMemorySessionStore();
    const sessionId = asSessionId("session_1");

    await expect(
      store.put({
        sessionId,
        version: 1,
        policyDigest: "policy_digest",
        recentMessages: [],
        updatedAtMs: 100,
      }),
    ).resolves.toEqual({ ok: true, value: undefined });

    await expect(
      store.put(
        {
          sessionId,
          version: 2,
          policyDigest: "policy_digest",
          recentMessages: [],
          updatedAtMs: 200,
        },
        0,
      ),
    ).resolves.toEqual({
      ok: false,
      error: {
        code: MeshErrorCode.Conflict,
        message: "version conflict",
      },
    });
  });
});

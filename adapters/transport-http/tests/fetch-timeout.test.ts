import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithTimeout } from "../src/client.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchWithTimeout", () => {
  it("aborts a control-plane request that never responds", async () => {
    vi.stubGlobal("fetch", (_input: string | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
    );

    await expect(fetchWithTimeout("http://mesh.test/health", {}, 20)).rejects.toThrow();
  });
});

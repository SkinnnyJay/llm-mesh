import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithTimeout, readJsonWithLimit } from "../src/client.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchWithTimeout", () => {
  it("aborts a control-plane request that never responds", async () => {
    vi.stubGlobal(
      "fetch",
      (_input: string | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );

    await expect(fetchWithTimeout("http://mesh.test/health", {}, 20)).rejects.toThrow();
  });
});

describe("readJsonWithLimit", () => {
  it("rejects a control-plane response whose declared byte length exceeds the budget", async () => {
    const response = new Response('{"ok":true}', {
      headers: { "content-length": "11" },
    });

    await expect(readJsonWithLimit(response, 10)).rejects.toThrow("byte budget");
  });
});

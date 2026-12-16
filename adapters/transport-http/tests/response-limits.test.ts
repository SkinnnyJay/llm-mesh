import { describe, expect, it } from "vitest";
import { fetchWithTimeout, readJsonWithLimit, readResponseBytesWithLimit } from "../src/client.js";

function bodyOf(size: number, declared?: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const chunk = new Uint8Array(Math.max(1, Math.ceil(size / 4))).fill(0x61);
      let sent = 0;
      while (sent < size) {
        const take = Math.min(chunk.byteLength, size - sent);
        controller.enqueue(chunk.subarray(0, take));
        sent += take;
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: declared === undefined ? {} : { "content-length": declared },
  });
}

describe("readResponseBytesWithLimit", () => {
  it("stops a peer that under-declares its Content-Length", async () => {
    await expect(readResponseBytesWithLimit(bodyOf(10_000, "5"), 100)).rejects.toThrow(
      "byte budget",
    );
  });

  it("stops a peer that sends no Content-Length at all", async () => {
    await expect(readResponseBytesWithLimit(bodyOf(10_000), 100)).rejects.toThrow("byte budget");
  });

  it("rejects an over-declared length without reading the body", async () => {
    await expect(readResponseBytesWithLimit(bodyOf(10, "999"), 100)).rejects.toThrow("byte budget");
  });

  it("accepts a body exactly at the limit", async () => {
    const bytes = await readResponseBytesWithLimit(bodyOf(100), 100);

    expect(bytes.byteLength).toBe(100);
  });

  it("rejects a body one byte over the limit", async () => {
    await expect(readResponseBytesWithLimit(bodyOf(101), 100)).rejects.toThrow("byte budget");
  });

  it("returns empty for a response with no body", async () => {
    expect((await readResponseBytesWithLimit(new Response(null))).byteLength).toBe(0);
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses a maxBytes of %s", async (maxBytes) => {
    await expect(readResponseBytesWithLimit(bodyOf(10), maxBytes)).rejects.toThrow(TypeError);
  });

  it("reassembles multi-chunk bodies in order", async () => {
    const bytes = await readResponseBytesWithLimit(bodyOf(64), 1_000);

    expect(bytes.byteLength).toBe(64);
    expect(new TextDecoder().decode(bytes)).toBe("a".repeat(64));
  });
});

describe("readJsonWithLimit", () => {
  it("parses a bounded body", async () => {
    const response = new Response('{"ok":true}');

    await expect(readJsonWithLimit(response, 100)).resolves.toEqual({ ok: true });
  });

  it("applies the same counter to an under-declared body", async () => {
    await expect(readJsonWithLimit(bodyOf(10_000, "5"), 100)).rejects.toThrow("byte budget");
  });
});

describe("fetchWithTimeout", () => {
  it.each([0, -1, 1.5, Number.NaN])("refuses a timeout of %s", (timeoutMs) => {
    expect(() => fetchWithTimeout("http://mesh.test/health", {}, timeoutMs)).toThrow(TypeError);
  });

  it("aborts when the caller's own signal fires before the timeout", async () => {
    const controller = new AbortController();
    const pending = fetchWithTimeout(
      "http://mesh.test/health",
      { signal: controller.signal },
      30_000,
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    controller.abort();

    await expect(pending).rejects.toThrow();
  });
});
